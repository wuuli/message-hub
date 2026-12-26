import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { InputError } from './config.mjs'
import { isChatId, isMessageId, isOpenId } from './lark.mjs'
import { isAutomationId } from './routes.mjs'

export const sendUsage = `
  node cli.mjs send (--reply-to 父消息编号 [--in-thread] | --chat 群或私聊编号 | --to-user 用户编号)
    [--mention-bot 机器人名称或编号]... [--mention-user 成员编号]...
    [--format text|markdown] [--text 正文 | --text-file -] [--transport web|larkagentx]
    [--interactive | --no-interactive] --request-key 唯一键
  node cli.mjs send confirm <发送编号> | send recall <发送编号>
  node cli.mjs sends [--limit 条数] | sends show <发送编号>`

export function parseSendArgs(argv) {
  const [command, action, id] = argv
  if (!['send', 'sends'].includes(command)) return
  const invalid = () => { throw new InputError(`用法：${sendUsage}`) }
  if (argv.length === 3 && isAutomationId(id) &&
      (command === 'sends' ? action === 'show' : ['confirm', 'recall'].includes(action))) {
    return { command, action, id }
  }
  if (command === 'sends') {
    if (argv.length === 1) return { command, limit: 20 }
    if (argv.length !== 3 || action !== '--limit' || !/^(?:[1-9]\d?|100)$/.test(id)) invalid()
    return { command, limit: Number(id) }
  }
  const flags = new Map()
  const mentions = []
  const users = []
  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i]
    if (flags.has(flag)) invalid()
    if (flag === '--in-thread' || flag === '--interactive' || flag === '--no-interactive') {
      flags.set(flag, true)
      continue
    }
    const value = argv[++i]
    if (typeof value !== 'string' || !value || value.startsWith('--')) invalid()
    if (flag === '--mention-bot' || flag === '--mention-user') {
      if (mentions.length + users.length >= 20 || value.length > 128 || !value.trim() || /[\p{Cc}\p{Cf}]/u.test(value)) invalid()
      if (flag === '--mention-user') users.push(value)
      else mentions.push(value)
    } else if (['--reply-to', '--chat', '--to-user', '--format', '--request-key', '--text', '--text-file', '--transport'].includes(flag)) {
      flags.set(flag, value)
    } else invalid()
  }
  if (flags.has('--interactive') && flags.has('--no-interactive')) invalid()
  const parentId = flags.get('--reply-to') ?? null
  const chatId = flags.get('--chat') ?? null
  const toUser = flags.get('--to-user') ?? null
  const format = flags.get('--format') ?? 'text'
  const inThread = flags.has('--in-thread')
  const interactive = flags.has('--interactive') ? true : flags.has('--no-interactive') ? false : null
  const key = flags.get('--request-key') ?? null
  const stdin = flags.has('--text-file')
  const transport = flags.get('--transport') ?? null

  const targetCount = Number(Boolean(parentId)) + Number(Boolean(chatId)) + Number(Boolean(toUser))
  if (targetCount !== 1) invalid()
  if (parentId && !isMessageId(parentId)) invalid()
  if (chatId && (!isChatId(chatId) || inThread)) invalid()
  if (toUser && (!isOpenId(toUser) || inThread || mentions.length || users.length)) invalid()
  if (!['text', 'markdown'].includes(format)) invalid()
  if (key !== null) {
    if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(key)) invalid()
  } else if (interactive !== true) {
    invalid()
  }
  if ((transport && !['web', 'larkagentx'].includes(transport)) ||
      (stdin && (flags.get('--text-file') !== '-' || flags.has('--text'))) ||
      (!stdin && !flags.has('--text') && !mentions.length && !users.length)) invalid()
  return {
    command, parentId, chatId, toUser, format, key, inThread, mentions, users, stdin, transport, interactive,
    text: flags.get('--text') ?? ''
  }
}

export async function readSendText(input, maxChars) {
  const chunks = []
  let size = 0
  for await (const chunk of input) {
    size += chunk.length
    if (size > maxChars * 4) throw new InputError('发送正文过长。')
    chunks.push(chunk)
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  } catch {
    throw new InputError('请提供 UTF-8 正文。')
  }
}

export async function confirmTerminal(preview, { input = process.stdin, output = process.stdout, signal } = {}) {
  const header = preview.startsWith('撤回') ? '撤回预览' : '发送预览'
  const action = preview.startsWith('撤回') ? '撤回' : '发送'
  output.write(`\n---------------- ${header} ----------------\n${preview}\n------------------------------------------\n`)
  const rl = createInterface({ input, output })
  try {
    const answer = await rl.question(`确认${action}？输入 y/yes 确认，其他任意键取消: `, signal ? { signal } : undefined)
    const normalized = answer.trim().toLowerCase()
    return normalized === 'y' || normalized === 'yes'
  } catch {
    return false
  } finally {
    rl.close()
  }
}

// Use a scrollable native dialog so the complete message is visible even for long text.
const dialog = `
  $ErrorActionPreference = 'Stop'
  Add-Type -AssemblyName System.Windows.Forms
  $form = New-Object Windows.Forms.Form
  $form.Text = 'Message Hub'
  $form.Width = 660
  $form.Height = 540
  $form.StartPosition = 'CenterScreen'
  $body = New-Object Windows.Forms.TextBox
  $body.Multiline = $true
  $body.ReadOnly = $true
  $body.ScrollBars = 'Vertical'
  $body.Dock = 'Fill'
  $body.Text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
  $panel = New-Object Windows.Forms.FlowLayoutPanel
  $panel.Dock = 'Bottom'
  $panel.Height = 40
  $cancel = New-Object Windows.Forms.Button
  $cancel.Text = '取消'
  $cancel.DialogResult = 'Cancel'
  $ok = New-Object Windows.Forms.Button
  $ok.Text = if ($body.Text.StartsWith('撤回')) { '撤回' } elseif ($body.Text.StartsWith('恢复')) { '恢复' } else { '发送' }
  $ok.DialogResult = 'OK'
  $panel.Controls.AddRange(@($cancel, $ok))
  $form.Controls.AddRange(@($body, $panel))
  $form.CancelButton = $cancel
  $form.ActiveControl = $cancel
  if ($form.ShowDialog() -eq 'OK') { exit 0 }
  exit 2
`

export function confirmOwner(preview) {
  if (process.platform !== 'win32' || !process.stdin.isTTY || !process.stdout.isTTY) {
    throw new InputError('请本人在 Windows 交互终端确认。')
  }
  const executable = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const { status } = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand',
    Buffer.from(dialog, 'utf16le').toString('base64')], { windowsHide: true, timeout: 120_000,
    input: Buffer.from(preview).toString('base64'), stdio: ['pipe', 'ignore', 'ignore'] })
  if (status !== 0 && status !== 2) throw new InputError('无法完成桌面确认或确认超时。')
  return status === 0
}

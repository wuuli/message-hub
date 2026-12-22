import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { InputError } from './config.mjs'
import { isChatId, isMessageId } from './lark.mjs'
import { isAutomationId } from './routes.mjs'

export const sendUsage = `
  node cli.mjs send (--reply-to 父消息编号 [--in-thread] | --chat 群编号) [--mention-bot 机器人名称或编号]... [--mention-user 成员编号]...
    [--text 正文 | --text-file -] [--transport web|larkagentx] --request-key 唯一键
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
    if (flag === '--in-thread') {
      flags.set(flag, true)
      continue
    }
    const value = argv[++i]
    if (typeof value !== 'string' || !value || value.startsWith('--')) invalid()
    if (flag === '--mention-bot' || flag === '--mention-user') {
      if (mentions.length + users.length >= 20 || value.length > 128 || !value.trim() || /[\p{Cc}\p{Cf}]/u.test(value)) invalid()
      if (flag === '--mention-user') users.push(value)
      else mentions.push(value)
    } else if (['--reply-to', '--chat', '--request-key', '--text', '--text-file', '--transport'].includes(flag)) {
      flags.set(flag, value)
    } else invalid()
  }
  const parentId = flags.get('--reply-to') ?? null
  const chatId = flags.get('--chat') ?? null
  const inThread = flags.has('--in-thread')
  const key = flags.get('--request-key')
  const stdin = flags.has('--text-file')
  const transport = flags.get('--transport') ?? null
  if ((parentId ? !isMessageId(parentId) || chatId : !isChatId(chatId) || inThread) ||
      !key || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(key) || (transport && !['web', 'larkagentx'].includes(transport)) ||
      (stdin && (flags.get('--text-file') !== '-' || flags.has('--text'))) ||
      (!stdin && !flags.has('--text') && !mentions.length && !users.length)) invalid()
  return { command, parentId, chatId, key, inThread, mentions, users, stdin, transport, text: flags.get('--text') ?? '' }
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

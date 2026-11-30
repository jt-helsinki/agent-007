// Telegram command parsing (task C02). Pure. A command is a message whose text starts with `/name`, optionally `/name@botname`
// (how Telegram addresses one bot among several in a group). Names are case-insensitive. Anything else is not a command.
// Authorisation (allowlisted sender, private chat) is the ingress layer's job (C01), not this parser's.

// `end` (C07) is an alias of `done`: ending a capture or `/add` session. `new [title]` opens a capture session (C07).
export type CommandName = 'new' | 'done' | 'end' | 'cancel' | 'help' | 'add'
const KNOWN: ReadonlySet<string> = new Set<CommandName>(['new', 'done', 'end', 'cancel', 'help', 'add'])

export type ParsedCommand =
  | { readonly kind: 'command'; readonly name: CommandName; readonly args: string }
  | { readonly kind: 'unknown_command' }

// Stryker disable next-line Regex: \s+ against \s: the extra whitespace lands in [\s\S]* and args is trimmed afterwards
const COMMAND = /^\/([A-Za-z][A-Za-z0-9_]{0,31})(?:@([A-Za-z][A-Za-z0-9_]{2,31}))?(?:\s+([\s\S]*))?$/
const SKU_ARGUMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/**
 * Returns null when the text is not a command or is addressed to another bot (`botUsername` given and different, compared
 * case-insensitively; without `botUsername` any suffix is accepted). `args` is the rest of the line(s), trimmed.
 */
export function parseCommand(text: string | null | undefined, botUsername?: string): ParsedCommand | null {
  if (typeof text !== 'string') return null
  const match = COMMAND.exec(text.trim().slice(0, 4096))
  if (!match) return null
  const [, name, bot, args] = match
  if (bot && botUsername && bot.toLowerCase() !== botUsername.replace(/^@/, '').toLowerCase()) return null
  const lower = name!.toLowerCase()
  if (!KNOWN.has(lower)) return { kind: 'unknown_command' }
  // Stryker disable next-line MethodExpression: the text is trimmed before matching, so args has no trailing whitespace and trim() is a no-op
  return { kind: 'command', name: lower as CommandName, args: (args ?? '').trim() }
}

/** The SKU argument of `/add <SKU>`: the first word, validated; null when absent or malformed. */
export function parseAddArgument(args: string): string | null {
  // Stryker disable next-line Regex: only the first token is used and leading whitespace is trimmed: splitting on \s or \s+ gives the same first token
  // Stryker disable next-line StringLiteral: split() always returns at least one element, so the fallback is never used
  const first = args.trim().split(/\s+/)[0] ?? ''
  return SKU_ARGUMENT.test(first) ? first : null
}

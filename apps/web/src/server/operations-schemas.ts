// Input schemas of the Settings server functions. Browser-safe: zod only. The chat id is a (possibly negative) integer in text form.
import { z } from 'zod'

export const saveNotificationsInput = z.strictObject({
  enabled: z.boolean(),
  /** Absent keeps the stored id; blank text is treated as absent. */
  chatId: z.string().trim().regex(/^-?\d{1,20}$/, 'chat_id_invalid').optional().or(z.literal('').transform(() => undefined)),
})

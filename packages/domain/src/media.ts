// Media constants shared by the database schema and the apps (task C09).

/** The only video content types ever stored or served (decision #98); detected from container magic bytes, never from a declared type. */
export const VIDEO_MIMES = ['video/mp4', 'video/quicktime', 'video/webm'] as const
export type VideoMime = (typeof VIDEO_MIMES)[number]

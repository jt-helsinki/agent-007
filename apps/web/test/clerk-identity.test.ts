// The two Clerk adapters (task H12): what they ask Clerk and how they read the answer. Clerk itself is mocked at its server module.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const auth = vi.fn()
const getUser = vi.fn()
vi.mock('@clerk/tanstack-react-start/server', () => ({ auth: () => auth(), clerkClient: () => ({ users: { getUser: (id: string) => getUser(id) } }) }))

// The setup file already loaded the real adapters (through session-user.ts): load them again so they bind to the mock above.
vi.resetModules()
const { clerkIdentity, clerkProfile } = await import('../src/server/clerk-identity')
beforeEach(() => {
  auth.mockReset()
  getUser.mockReset()
})

describe('clerkIdentity', () => {
  it('returns the user and session ids of an authenticated request', async () => {
    auth.mockResolvedValue({ isAuthenticated: true, userId: 'user_1', sessionId: 'sess_1' })
    expect(await clerkIdentity()).toEqual({ userId: 'user_1', sessionId: 'sess_1' })
  })
  it.each([
    ['not authenticated', { isAuthenticated: false, userId: null, sessionId: null }],
    ['authenticated without a user id', { isAuthenticated: true, userId: null, sessionId: 'sess_1' }],
    ['authenticated without a session id', { isAuthenticated: true, userId: 'user_1', sessionId: null }],
    ['an empty user id', { isAuthenticated: true, userId: '', sessionId: 'sess_1' }],
  ])('returns null when %s', async (_name, state) => {
    auth.mockResolvedValue(state)
    expect(await clerkIdentity()).toBeNull()
  })
})

const person = (over: Record<string, unknown> = {}) => ({
  primaryEmailAddressId: 'idn_2', firstName: 'Ada', lastName: 'Lovelace', username: 'ada',
  emailAddresses: [
    { id: 'idn_1', emailAddress: 'other@example.test', verification: { status: 'verified' } },
    { id: 'idn_2', emailAddress: 'primary@example.test', verification: { status: 'verified' } },
  ],
  ...over,
})

describe('clerkProfile', () => {
  it('asks Clerk for that user and returns the PRIMARY address (not the first), verified, with the full name', async () => {
    getUser.mockResolvedValue(person())
    expect(await clerkProfile('user_9')).toEqual({ email: 'primary@example.test', verified: true, name: 'Ada Lovelace' })
    expect(getUser).toHaveBeenCalledWith('user_9')
  })
  it.each([['unverified'], ['expired'], ['failed']])('is not verified when the primary address is %s', async (status) => {
    getUser.mockResolvedValue(person({ emailAddresses: [{ id: 'idn_2', emailAddress: 'primary@example.test', verification: { status } }] }))
    expect((await clerkProfile('user_9'))?.verified).toBe(false)
  })
  it('is not verified without a verification object, and has no address without a primary one', async () => {
    getUser.mockResolvedValue(person({ emailAddresses: [{ id: 'idn_2', emailAddress: 'primary@example.test', verification: null }] }))
    expect((await clerkProfile('user_9'))?.verified).toBe(false)
    getUser.mockResolvedValue(person({ primaryEmailAddressId: null }))
    expect(await clerkProfile('user_9')).toEqual({ email: null, verified: false, name: 'Ada Lovelace' })
  })
  it('names the person from the first name, the last name, the user name, or nothing', async () => {
    getUser.mockResolvedValue(person({ lastName: null }))
    expect((await clerkProfile('u'))?.name).toBe('Ada')
    getUser.mockResolvedValue(person({ firstName: null, lastName: 'Lovelace' }))
    expect((await clerkProfile('u'))?.name).toBe('Lovelace')
    getUser.mockResolvedValue(person({ firstName: null, lastName: null }))
    expect((await clerkProfile('u'))?.name).toBe('ada')
    getUser.mockResolvedValue(person({ firstName: null, lastName: null, username: null }))
    expect((await clerkProfile('u'))?.name).toBeNull()
  })
  it('is null for a user Clerk does not know (404), but rethrows every other failure', async () => {
    getUser.mockRejectedValue(Object.assign(new Error('not found'), { status: 404 }))
    expect(await clerkProfile('user_9')).toBeNull()
    getUser.mockRejectedValue(Object.assign(new Error('rate limited'), { status: 429 }))
    await expect(clerkProfile('user_9')).rejects.toThrow('rate limited')
    getUser.mockRejectedValue(new Error('network'))
    await expect(clerkProfile('user_9')).rejects.toThrow('network')
  })
})

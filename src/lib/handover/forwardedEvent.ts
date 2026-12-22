/**
 * Marks the one request in which a provider webhook was passed on by the new app and already
 * checked against the shared secret (SW-19, SW-23). Only the hand-over route sets it, in memory,
 * so nothing in an incoming request can.
 */
import { AsyncLocalStorage } from 'async_hooks'

const passedOn = new AsyncLocalStorage<true>()

export const isPassedOnEvent = (): boolean => passedOn.getStore() === true

export function runAsPassedOnEvent<T>(work: () => Promise<T>): Promise<T> {
  return passedOn.run(true, work)
}

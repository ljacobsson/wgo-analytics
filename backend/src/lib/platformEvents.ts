import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { workspacesOn } from './tenancy';

/**
 * Workspaces mode: what happens to workspaces, as events on the account's default EventBridge bus (source "wgo",
 * the stack name in `detail.stack`), for whatever runs the platform around WGO (e.g. a billing service) to react to:
 *   Workspace Created  {workspaceId, name, owner}
 *   Workspace Deleted  {workspaceId, name, by}
 *   Workspace Usage    {workspaceId, month, signals, limit, percent}   (when usage crosses 80% / 100% of its limit)
 * Off outside Workspaces mode, and when EVENTS_SOURCE is unset (local development).
 */

export type PlatformEvent =
  | { type: 'Workspace Created'; detail: { workspaceId: string; name: string; owner: string } }
  | { type: 'Workspace Deleted'; detail: { workspaceId: string; name: string; by: string } }
  | { type: 'Workspace Usage'; detail: { workspaceId: string; month: string; signals: number; limit: number; percent: number } };

type Publisher = (e: PlatformEvent) => Promise<void>;

let eb: EventBridgeClient | undefined;
const ebPublisher: Publisher = async (e) => {
  eb ??= new EventBridgeClient({});
  await eb.send(new PutEventsCommand({
    Entries: [{ Source: 'wgo', DetailType: e.type, Detail: JSON.stringify({ ...e.detail, stack: process.env.EVENTS_SOURCE }) }],
  }));
};

let publisher: Publisher | null = null;
/** Tests: capture events instead of sending them (null restores EventBridge). */
export const setEventPublisher = (p: Publisher | null) => { publisher = p; };

/** Never throws: a lost event must not undo what already happened. */
export async function emitPlatformEvent(e: PlatformEvent): Promise<void> {
  if (!workspacesOn()) return;
  const send = publisher ?? (process.env.EVENTS_SOURCE ? ebPublisher : null);
  if (!send) return;
  try {
    await send(e);
  } catch (err) {
    console.warn('emitting platform event failed', e.type, err);
  }
}

/**
 * The number on the Tasks badge: everything open that needs the user, which is exactly the
 * list of waiting cards the Tasks board shows. Pure, so the server summary (GET /api/needs-you),
 * the sidebar badge and the Tasks board banner all count the same way.
 *
 * - Every needs-you item counts once by id (pending approvals, questions, connect cards, setup
 *   reviews). The needs-you reader already folds mirrored approvals into one item.
 * - Every task marked "needs input" counts once by id. Linked loop and handoff gates already
 *   reuse one task per decision, so a decision is never both a task and a second task.
 * - Work in progress and finished work never count.
 */
export interface CountableItem { botId: string; id?: string; type?: string }
export interface CountableTask { botId: string; state: string; id?: string }

export function waitingCount(items: readonly CountableItem[], tasks: readonly CountableTask[]): number {
  const unique = new Set(items.map(item => `item:${item.id ?? `${item.type}:${item.botId}`}`));
  tasks.forEach((task, index) => { if (task.state === 'needs_input') unique.add(`task:${task.id ?? index}`); });
  return unique.size;
}

import { afterEach, describe, expect, test } from "bun:test"

import { runTaskCancel } from "../tools/control/cancel"
import { runTaskOutput } from "../tools/output/output"
import { bounded, concurrencyOf, hostHolds, recordAt, sessionOf } from "./rpc-host/__fixtures__/cancel-lane"
import { HOST_CHILD_MODEL, startHostWorld, type HostWorld } from "./rpc-host/__fixtures__/host-world"
import { manualRecoveryClock } from "./rpc-host/__fixtures__/manual-recovery-clock"

const worlds: HostWorld[] = []

afterEach(async () => {
  for (const world of worlds.splice(0)) await world.cleanup()
})

function createBackoffGate() {
  const pending: Array<{ readonly ms: number; readonly resolve: () => void }> = []
  let onEnter: (() => void) | undefined
  return {
    wait: (ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        pending.push({ ms, resolve })
        onEnter?.()
        onEnter = undefined
      }),
    nextWait: async (): Promise<{ readonly ms: number; readonly resolve: () => void }> => {
      if (pending.length === 0) {
        await new Promise<void>((resolve) => {
          onEnter = resolve
        })
      }
      const next = pending.shift()
      if (next === undefined) throw new Error("expected a scheduled retry wait")
      return next
    },
  }
}

async function waitForCondition(predicate: () => boolean, label: string): Promise<void> {
  for (let tick = 0; tick < 200; tick += 1) {
    if (predicate()) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error(`condition never held: ${label}`)
}

async function setupSilentLane(sessionId: string, childCount: number, retrySchedule: readonly number[]) {
  const world = await startHostWorld({ sessionProcesses: true, transcripts: true })
  worlds.push(world)
  const clock = manualRecoveryClock()
  const backoff = createBackoffGate()
  let nowMs = Date.parse("2026-12-22T07:00:00.000Z")
  let listFails = false
  const parent = world.connect(sessionId, {
    settings: { default_concurrency: 1, global_concurrency: 1 },
    reattachDelaysMs: [0, 0],
    recoveryClock: clock,
    now: () => nowMs,
    deferredRetryBackoffMs: retrySchedule,
    hostRetryWait: backoff.wait,
    failListSessions: () => listFails,
  })
  await parent.startChildren(childCount)
  return {
    world,
    parent,
    clock,
    backoff,
    getNow: () => nowMs,
    advanceNow: (ms: number) => {
      nowMs += ms
    },
    setListFails: (fails: boolean) => {
      listFails = fails
    },
  }
}

async function exhaustToUnconfirmed(
  lane: Awaited<ReturnType<typeof setupSilentLane>>,
  taskId: string,
  reason: string,
): Promise<void> {
  lane.world.host.withholdReply("open_session")
  lane.setListFails(true)
  const reopenAsked = lane.world.host.waitForCommand("open_session")
  lane.world.host.cutConnections()
  await reopenAsked
  await runTaskCancel(lane.parent.manager, { task_id: taskId, reason }, lane.parent.sessionId)
  lane.advanceNow(180_000)
  lane.clock.expire()
  const retry = await lane.backoff.nextWait()
  lane.advanceNow(retry.ms)
  retry.resolve()
  await waitForCondition(
    () => lane.parent.store.load(taskId)?.cancel_requested?.unconfirmed_at !== undefined,
    "child marked stop_unconfirmed",
  )
}

describe("unconfirmed host-session cancel lifecycle (#17620)", () => {
  test("#given an unresponsive host during recovery #when cancelled and host later acknowledges #then cancel_pending is observable and late ack ends cancelled", async () => {
    // given
    const lane = await setupSilentLane("parent-late-ack", 2, [])
    const { world, parent } = lane
    const childA = recordAt(parent, 0)
    const childB = recordAt(parent, 1)
    const sessionA = sessionOf(world, childA)
    const releaseOpen = world.host.holdReply("open_session")
    const reopenAsked = world.host.waitForCommand("open_session")
    world.host.cutConnections()
    await reopenAsked

    // when
    const cancelled = await bounded(
      runTaskCancel(parent.manager, { task_id: childA.task_id, reason: "stop A" }, parent.sessionId),
      "task_cancel",
    )
    const cancellingOutput = await runTaskOutput(
      { manager: parent.manager, stateDir: parent.store.stateDir, now: lane.getNow },
      { task_id: childA.task_id },
      parent.sessionId,
    )

    // then
    expect(cancelled.details).toMatchObject({ kind: "cancel_pending", task_id: childA.task_id })
    expect(parent.store.load(childA.task_id)?.status).toBe("running")
    expect(parent.store.load(childA.task_id)?.cancel_requested?.unconfirmed_at).toBeUndefined()
    expect(cancellingOutput.details).toMatchObject({
      kind: "status",
      snapshot: { status: "running", cancel_state: "cancelling" },
    })
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
    expect(parent.store.load(childB.task_id)?.status).toBe("pending")

    // when
    const closed = world.host.waitForCommand("close_session")
    const nextPrompt = world.host.waitForCommand("prompt")
    releaseOpen()
    await bounded(closed, "late close_session")
    const settledA = await bounded(parent.manager.waitFor(childA.task_id), "cancelled record")
    await bounded(sessionA.processExit ?? Promise.resolve(), "childA exit")
    await bounded(nextPrompt, "childB prompt")

    // then
    expect(settledA.status).toBe("cancelled")
    expect(hostHolds(world, childA)).toBe(false)
    expect(parent.store.load(childB.task_id)?.status).toBe("running")
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
  })

  test("#given permanent host silence across 180s bound and retries #when exhausted #then task ends stop_unconfirmed with no false cancelled, slot releases once, and late ack never exceeds limit", async () => {
    // given
    const retrySchedule = [5_000, 15_000, 30_000]
    const lane = await setupSilentLane("parent-unconfirmed", 3, retrySchedule)
    const { world, parent, clock, backoff } = lane
    const childA = recordAt(parent, 0)
    const childB = recordAt(parent, 1)
    const childC = recordAt(parent, 2)
    const sessionA = sessionOf(world, childA)

    world.host.withholdReply("open_session")
    lane.setListFails(true)
    const reopenAsked = world.host.waitForCommand("open_session")
    world.host.cutConnections()
    await reopenAsked

    // when
    const cancelled = await runTaskCancel(
      parent.manager,
      { task_id: childA.task_id, reason: "abort A" },
      parent.sessionId,
    )
    expect(cancelled.details).toMatchObject({ kind: "cancel_pending", task_id: childA.task_id })
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
    expect(parent.store.load(childB.task_id)?.status).toBe("pending")

    lane.advanceNow(180_000)
    clock.expire()
    const firstRetry = await backoff.nextWait()
    expect(firstRetry.ms).toBe(5_000)
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
    expect(parent.store.load(childA.task_id)?.cancel_requested?.unconfirmed_at).toBeUndefined()
    expect(parent.store.load(childB.task_id)?.status).toBe("pending")

    lane.advanceNow(firstRetry.ms)
    firstRetry.resolve()
    for (let step = 1; step < retrySchedule.length; step += 1) {
      const retry = await backoff.nextWait()
      lane.advanceNow(retry.ms)
      retry.resolve()
    }
    await waitForCondition(
      () => parent.store.load(childA.task_id)?.cancel_requested?.unconfirmed_at !== undefined,
      "childA marked stop_unconfirmed",
    )

    // then
    const unconfirmedA = parent.store.load(childA.task_id)
    expect(unconfirmedA?.status).toBe("running")
    expect(unconfirmedA?.cancel_requested?.unconfirmed_at).toBeDefined()
    expect(concurrencyOf(parent).leaseState(childA.task_id, childA.notification.run_epoch)).toBeUndefined()
    expect(concurrencyOf(parent).leaseState(childB.task_id, childB.notification.run_epoch)).toBe("held")
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
    expect(parent.store.load(childC.task_id)?.status).toBe("pending")

    const unconfirmedOutput = await runTaskOutput(
      { manager: parent.manager, stateDir: parent.store.stateDir, now: lane.getNow },
      { task_id: childA.task_id },
      parent.sessionId,
    )
    expect(unconfirmedOutput.details).toMatchObject({
      kind: "status",
      snapshot: { status: "running", cancel_state: "stop_unconfirmed" },
    })
    expect(unconfirmedOutput.content[0]?.type === "text" ? unconfirmedOutput.content[0].text : "").toContain(
      "previous task may still be running on the host",
    )

    // when
    const promptB = world.host.waitForCommand("prompt")
    const closedA = world.host.waitForCommand("close_session")
    lane.setListFails(false)
    world.host.allowReply("open_session")
    await bounded(promptB, "Task B prompt")
    await bounded(closedA, "orphaned Task A close on reconnect")
    await bounded(sessionA.processExit ?? Promise.resolve(), "Task A process exit")
    await waitForCondition(() => parent.store.load(childA.task_id)?.status === "cancelled", "Task A settled cancelled")

    // then
    expect(hostHolds(world, childA)).toBe(false)
    expect(parent.store.load(childB.task_id)?.status).toBe("running")
    expect(parent.store.load(childC.task_id)?.status).toBe("pending")
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
    expect(concurrencyOf(parent).queuePosition(HOST_CHILD_MODEL, childC.task_id)).toBe(1)
  })

  test("#given a task in stop_unconfirmed #when a second task_cancel runs after host returns #then it proceeds cleanly to cancelled", async () => {
    // given
    const lane = await setupSilentLane("parent-second-cancel", 1, [5_000])
    const { world, parent } = lane
    const childA = recordAt(parent, 0)
    const sessionA = sessionOf(world, childA)
    await exhaustToUnconfirmed(lane, childA.task_id, "first cancel reason")

    // when
    lane.setListFails(false)
    world.host.allowReply("open_session")
    const second = await runTaskCancel(
      parent.manager,
      { task_id: childA.task_id, reason: "retry cancel" },
      parent.sessionId,
    )
    await bounded(sessionA.processExit ?? Promise.resolve(), "childA process exit")

    // then
    expect(second.details).toMatchObject({ kind: "cancelled", task_id: childA.task_id, status: "cancelled" })
    expect(parent.store.load(childA.task_id)?.status).toBe("cancelled")
    expect(parent.store.load(childA.task_id)?.error_message).toBe("first cancel reason")
    expect(hostHolds(world, childA)).toBe(false)
  })

  test("#given a stop_unconfirmed task surviving an app restart #when host reconnects later #then explicit cleanup stops the orphan and never resumes it", async () => {
    // given
    const lane = await setupSilentLane("parent-restart", 1, [5_000])
    const { world, parent: parent1 } = lane
    const childA = recordAt(parent1, 0)
    const sessionA = sessionOf(world, childA)
    await exhaustToUnconfirmed(lane, childA.task_id, "stop before restart")

    // when
    await parent1.lifecycle.suspendOnSessionShutdown({ parentSessionId: parent1.sessionId, reason: "restart" })
    parent1.lifecycle.dispose?.()
    const markAfterRestart = world.host.commands.length
    let listFails = true
    const parent2 = world.connect("parent-restart", {
      settings: { default_concurrency: 1, global_concurrency: 1 },
      reattachDelaysMs: [0, 0],
      recoveryClock: manualRecoveryClock(),
      now: lane.getNow,
      failListSessions: () => listFails,
    })
    await parent2.lifecycle.reconcileOnSessionStart(parent2.sessionId)

    // then
    expect(parent2.store.load(childA.task_id)?.status).toBe("running")
    expect(parent2.store.load(childA.task_id)?.cancel_requested?.unconfirmed_at).toBeDefined()
    expect(hostHolds(world, childA)).toBe(true)

    // when
    listFails = false
    world.host.allowReply("open_session")
    const outcomes = await parent2.lifecycle.notifyHostReachable?.(world.host.socketPath)
    await bounded(sessionA.processExit ?? Promise.resolve(), "orphaned childA exit")

    // then
    expect(outcomes?.some((outcome) => outcome.task_id === childA.task_id)).toBe(true)
    expect(parent2.store.load(childA.task_id)?.status).toBe("cancelled")
    expect(hostHolds(world, childA)).toBe(false)
    expect(world.host.commands.slice(markAfterRestart).map((command) => command.type)).not.toContain("prompt")
  })
})

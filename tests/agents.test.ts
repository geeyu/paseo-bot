#!/usr/bin/env node
/** 关联聊天恢复：closed 会话通过 reload 重新打开，归档会话不尝试恢复。 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { refreshLinkedAgent, waitForTask, type Agent } from "../server/agents.ts";
import { UserFacingError } from "../shared/errors.ts";

type Snapshot = { agent: { status: "idle" | "closed"; archivedAt: string | null } };

function snapshot(status: Snapshot["agent"]["status"], archivedAt: string | null = null): Snapshot {
  return { agent: { status, archivedAt } };
}

function stubAgent(input: {
  initial: Snapshot;
  reloaded?: Snapshot | null | Error;
}) {
  const calls = { refresh: 0, reload: 0, timeline: 0 };
  const agent = {
    async refresh(): Promise<Snapshot> {
      calls.refresh += 1;
      return input.initial;
    },
    async reload(): Promise<Snapshot | null> {
      calls.reload += 1;
      if (input.reloaded instanceof Error) throw input.reloaded;
      return input.reloaded ?? null;
    },
    timeline: {
      async refetch() {
        calls.timeline += 1;
        return { error: null, entries: [] };
      },
    },
  } as unknown as Agent;
  return { agent, calls };
}

describe("refreshLinkedAgent", () => {
  it("closed 会话通过 reload 恢复并返回刷新后的快照", async () => {
    const reloaded = snapshot("idle");
    const { agent, calls } = stubAgent({ initial: snapshot("closed"), reloaded });
    const result = await refreshLinkedAgent(agent);
    assert.equal(result, reloaded);
    assert.deepEqual({ reload: calls.reload, timeline: calls.timeline }, { reload: 1, timeline: 0 });
  });

  it("idle 会话不触发 reload", async () => {
    const initial = snapshot("idle");
    const { agent, calls } = stubAgent({ initial });
    assert.equal(await refreshLinkedAgent(agent), initial);
    assert.equal(calls.reload, 0);
  });

  it("已归档会话即使 closed 也不尝试恢复", async () => {
    const initial = snapshot("closed", "2026-12-16T00:00:00.000Z");
    const { agent, calls } = stubAgent({ initial });
    assert.equal(await refreshLinkedAgent(agent), initial);
    assert.equal(calls.reload, 0);
  });

  it("reload 失败时抛出带原因的用户错误", async () => {
    const { agent } = stubAgent({
      initial: snapshot("closed"),
      reloaded: new Error("provider unavailable"),
    });
    await assert.rejects(refreshLinkedAgent(agent), (error: unknown) => {
      assert.ok(error instanceof UserFacingError);
      assert.match(error.message, /provider unavailable/);
      return true;
    });
  });
});

describe("waitForTask timeout & cancellation", () => {
  it("总超时后按剩余预算等待、自动调用 agent.stop() 与 onTimeout 并抛出 UserFacingError", async () => {
    const budgets: number[] = [];
    let stopped = 0;
    let timedOut = 0;
    const agent = {
      async waitForFinish(ms: number) {
        budgets.push(ms);
        await new Promise((r) => setTimeout(r, Math.min(ms, 30)));
        return { status: "timeout" };
      },
      async stop() {
        stopped += 1;
      },
    } as unknown as Agent;

    const ac = new AbortController();
    await assert.rejects(
      () =>
        waitForTask(agent, ac.signal, undefined, new Set(), undefined, {
          timeoutMs: 75,
          onTimeout: () => {
            timedOut += 1;
          },
        }),
      (error: unknown) => {
        assert.ok(error instanceof UserFacingError);
        assert.match(error.message, /超时/);
        return true;
      },
    );
    assert.equal(stopped, 1);
    assert.equal(timedOut, 1);
    assert.ok(budgets.length >= 1);
    assert.ok(budgets.every((b) => b <= 75), `每次等待预算不得超过总超时：${budgets.join(",")}`);
  });

  it("支持第 6 参数直接传入数字 timeoutMs，且在超时前完成时正常返回并不调用 stop", async () => {
    let stopped = 0;
    let calls = 0;
    const agent = {
      async waitForFinish() {
        calls += 1;
        return { status: "idle", lastMessage: "done" };
      },
      async stop() {
        stopped += 1;
      },
    } as unknown as Agent;

    const ac = new AbortController();
    const res = await waitForTask(agent, ac.signal, undefined, new Set(), undefined, 5_000);
    assert.equal(res.status, "idle");
    assert.equal(calls, 1);
    assert.equal(stopped, 0);
  });

  it("底层 waitForFinish 自身挂起超过总超时时仍会强制中止释放队列", async () => {
    let stopped = 0;
    const agent = {
      waitForFinish() {
        return new Promise(() => {});
      },
      async stop() {
        stopped += 1;
      },
    } as unknown as Agent;

    const ac = new AbortController();
    await assert.rejects(
      () => waitForTask(agent, ac.signal, undefined, new Set(), undefined, 60),
      (error: unknown) => {
        assert.ok(error instanceof UserFacingError);
        assert.match(error.message, /释放队列/);
        return true;
      },
    );
    assert.equal(stopped, 1);
  });
});

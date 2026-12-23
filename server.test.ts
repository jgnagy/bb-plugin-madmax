// bb-plugin-madmax — backend tests against the fake plugin host.
//
// The fake host runs the real server.ts with a process-local SQLite store and
// a recordable bb.sdk: every spawn, section, project, and send call below is a
// stub whose arguments the assertions inspect. No BB server is needed.
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin, {
  createSpawnLockStore,
  detectGiteaCli,
  forgeFromRemote,
  looksLikeGiteaCli,
  parseForgePrState,
  parsePrUrls,
  parseReport,
  reportParams,
  reportRules,
  type Bead,
} from "./server";

const execFileAsync = promisify(execFile);
const bdAvailable = await execFileAsync("bd", ["--version"])
  .then(() => true)
  .catch(() => false);

type TownHallShape = {
  status: { townProjectId: string | null };
  convoys: {
    id: string;
    title: string;
    status: string;
    beads: {
      id: string;
      title: string;
      status: string;
      ready: boolean;
      threadId: string | null;
      threadState: string | null;
    }[];
  }[];
  looseBeads: { id: string }[];
  events: { at: number; kind: string; message: string }[];
};

interface Host {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  host: any;
}

/** Escapes a literal path for use inside a RegExp. */
function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Stubs the sdk for a start flow without running it. Returns the spawned ids. */
function stubTownStart(host: Host["host"]) {
  const spawned: string[] = [];
  host.harness.inspection.sdk.stub("threadSections.list", () => []);
  host.harness.inspection.sdk.stub("threadSections.create", () => ({ id: "sec_town", name: "Town" }));
  host.harness.inspection.sdk.stub("projects.get", (args: { projectId: string }) => ({
    id: args.projectId,
    name: args.projectId === "proj_rig" ? "Rig One" : "MyTown",
  }));
  host.harness.inspection.sdk.stub("hosts.list", () => [{ id: "host_1", status: "connected" }]);
  let counter = 0;
  host.harness.inspection.sdk.stub("threads.spawn", () => {
    const thread = makeThreadResponse({ id: `thr_spawn_${counter++}`, status: "starting" });
    spawned.push(thread.id);
    return thread;
  });
  host.harness.inspection.sdk.stub("threads.send", () => ({ ok: true }));
  return spawned;
}

/** Stubs the sdk for a start/sling flow and returns the spawned thread ids. */
async function startTown(host: Host["host"]) {
  const spawned = stubTownStart(host);
  const started = (await host.harness.behavior.callRpc("start", { projectId: "proj_town" })) as {
    threadId: string;
    created: boolean;
  };
  return { started, spawned };
}

describe("madmax town backend", () => {
  const hosts: Host["host"][] = [];

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose();
  });

  async function makeHost() {
    const host = createFakePluginHost({ pluginId: "madmax", agentSkillIds: ["mayor", "polecat"] });
    hosts.push(host);
    await plugin(host.bb);
    return host;
  }

  it("loads and registers its surfaces", async () => {
    const host = await makeHost();
    const registrations = host.harness.inspection.registrations;
    expect(registrations.cli?.name).toBe("madmax");
    expect(registrations.rpcMethods).toEqual(
      expect.arrayContaining(["status", "start", "rigAdd", "rigRemove"]),
    );
    expect(registrations.agentTools.map((tool: { name: string }) => tool.name)).toEqual(
      expect.arrayContaining(["town_sling", "town_roster", "town_inspect", "town_nudge", "polecat_report"]),
    );
  });

  it("scopes town-local skills by role: mayor sees owner skills, polecats don't", async () => {
    const host = await makeHost();
    host.harness.inspection.sdk.stub("threadSections.list", () => []);
    host.harness.inspection.sdk.stub("threadSections.create", () => ({ id: "sec_town", name: "Town" }));
    host.harness.inspection.sdk.stub("hosts.list", () => [{ id: "host_1", status: "connected" }]);
    host.harness.inspection.sdk.stub("threads.send", () => ({ ok: true }));
    host.harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
    let spawnCounter = 0;
    host.harness.inspection.sdk.stub("threads.spawn", () =>
      makeThreadResponse({ id: `thr_towntest_${spawnCounter++}`, status: "starting" }));
    const townDir = await mkdtemp(join(tmpdir(), "madmax-town-"));
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(townDir, "skills", "shared", "release-ritual"), { recursive: true });
    await mkdir(join(townDir, "skills", "mayor", "budgeting"), { recursive: true });
    await mkdir(join(townDir, "skills", "polecat", "flaky-tests"), { recursive: true });
    await writeFile(join(townDir, "town.md"), "# Town rules\n\nReleases happen on Tuesdays.\n");
    await writeFile(
      join(townDir, "skills", "shared", "release-ritual", "SKILL.md"),
      "---\nname: release-ritual\ndescription: How this town cuts a release\n---\n\nTag vX.Y.Z, then push.\n",
    );
    await writeFile(
      join(townDir, "skills", "mayor", "budgeting", "SKILL.md"),
      "---\nname: budgeting\ndescription: How the Mayor accounts for model spend\n---\n\nSpend wisely.\n",
    );
    await writeFile(
      join(townDir, "skills", "polecat", "flaky-tests", "SKILL.md"),
      "---\nname: flaky-tests\ndescription: Retrying flaky tests the town way\n---\n\nRerun once, then quarantine.\n",
    );
    host.harness.inspection.sdk.stub("projects.get", (args: { projectId: string }) => ({
      id: args.projectId,
      name: "MyTown",
      sources: [{ id: "src_1", projectId: args.projectId, hostId: "host_1", isDefault: true, path: townDir, type: "local_path" }],
    }));
    host.harness.inspection.sdk.stub("projects.fileContent", () => ({
      content: "# Town rules\n\nReleases happen on Tuesdays.\n",
      contentEncoding: "utf8",
    }));

    await host.harness.behavior.callRpc("start", { projectId: "proj_town" });
    const spawns = host.harness.inspection.sdk.callsTo("threads.spawn");
    const mayorPrompt = String((spawns[0]![0] as { prompt: string }).prompt);
    expect(mayorPrompt).toContain(townDir);
    expect(mayorPrompt).toContain("town.md");
    expect(mayorPrompt).toContain("Releases happen on Tuesdays.");
    expect(mayorPrompt).toContain("release-ritual");
    expect(mayorPrompt).toContain("budgeting");
    expect(mayorPrompt).toContain("Spend wisely.");
    expect(mayorPrompt).not.toContain("flaky-tests"); // polecat-only

    // Sling a polecat and check its brief sees shared + polecat skills, not mayor-only ones.
    await host.harness.behavior.callAgentTool(
      "town_sling",
      { title: "Fix the cart", mission: "Fix the cart total bug." },
      { threadId: "thr_towntest_0" },
    );
    const spawnsAfter = host.harness.inspection.sdk.callsTo("threads.spawn");
    const polecatSpawn = spawnsAfter.find((call) =>
      String((call[0] as { pluginMetadata?: { role?: string } }).pluginMetadata?.role) === "polecat",
    );
    expect(polecatSpawn).toBeDefined();
    const polecatPrompt = String((polecatSpawn![0] as { prompt: string }).prompt);
    expect(polecatPrompt).toContain("release-ritual");
    expect(polecatPrompt).toContain("flaky-tests");
    expect(polecatPrompt).not.toContain("budgeting");
    expect(polecatPrompt).not.toContain("## Finalization");
  });

  it("slings with owner-approved PR authorization in the brief", async () => {
    const host = await makeHost();
    await host.harness.behavior.callRpc("rigAdd", { projectId: "proj_rig", forge: "gh" });
    const { started } = await startTown(host);
    await host.harness.behavior.callAgentTool(
      "town_sling",
      {
        title: "Fix checkout totals",
        mission: "Totals double-count tax; fix and verify with the cart test.",
        openPr: true,
        rigProjectId: "proj_rig",
      },
      { threadId: started.threadId },
    );
    const spawns = host.harness.inspection.sdk.callsTo("threads.spawn");
    const prompt = (spawns[spawns.length - 1]![0] as { prompt: string }).prompt;
    expect(prompt).toContain("The owner approved opening a pull request for this task.");
    expect(prompt).toContain("gh pr create");
    expect(prompt).toContain("Put the pull/merge request URL in your final report.");
    expect(prompt).toContain("## Finalization");
    expect(prompt).toContain("gh pr edit");
    expect(prompt).toContain("Do not report ready until the PR description is accurate and legible.");
  });

  it("adopts an existing thread as a polecat and re-points a Mayor", async () => {
    const host = await makeHost();
    const { started } = await startTown(host);
    host.harness.inspection.sdk.stub("threads.update", () => ({ ok: true }));
    // A pre-madmax worker thread, idle, in a project of its own.
    host.harness.inspection.sdk.stub("threads.get", (args: { threadId: string }) =>
      makeThreadResponse({
        id: args.threadId,
        status: "idle",
        projectId: "proj_elsewhere",
        title: "Old worker thread",
        deletedAt: null,
        archivedAt: null,
      }));

    const adopted = await host.harness.behavior.callAgentTool(
      "town_adopt",
      { threadId: "thr_pre_madmax" },
      { threadId: started.threadId },
    );
    expect(String(adopted)).toContain("Adopted thread thr_pre_madmax as polecat");

    // The thread was re-filed into the Town section, visibly, un-renamed.
    const updates = host.harness.inspection.sdk.callsTo("threads.update");
    expect(updates[updates.length - 1]![0]).toMatchObject({
      threadId: "thr_pre_madmax",
      sectionId: "sec_town",
      visibility: "visible",
    });

    // It appears on the roster and is gated like a polecat.
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; role: string }[];
    };
    const adoptedRow = status.threads.find((thread) => thread.threadId === "thr_pre_madmax");
    expect(adoptedRow?.role).toBe("polecat");
    const configuration = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ thread: { id: "thr_pre_madmax" } }),
    );
    expect(configuration.tools.map((tool: { name: string }) => tool.name)).toEqual(["polecat_report", "polecat_request_review"]);

    // Adopting a new Mayor retires the old one and re-points the roster.
    host.harness.inspection.sdk.stub("threads.get", (args: { threadId: string }) =>
      makeThreadResponse({
        id: args.threadId,
        status: "idle",
        projectId: "proj_town",
        title: "New Mayor thread",
        deletedAt: null,
        archivedAt: null,
      }));
    const reMayored = await host.harness.behavior.callAgentTool(
      "town_adopt",
      { threadId: "thr_new_mayor", role: "mayor" },
      { threadId: started.threadId },
    );
    expect(String(reMayored)).toContain("The previous Mayor is retired");
    const after = (await host.harness.behavior.callRpc("status", null)) as {
      mayor: { threadId: string } | null;
      threads: { threadId: string; role: string; mayorThreadId: string | null }[];
    };
    expect(after.mayor?.threadId).toBe("thr_new_mayor");
    const rePointed = after.threads.find((thread) => thread.threadId === "thr_pre_madmax");
    expect(rePointed?.mayorThreadId).toBe("thr_new_mayor");
  });

  it("reconcile repairs a managed thread bb left untitled", async () => {
    const host = await makeHost();
    const { started } = await startTown(host);
    host.harness.inspection.sdk.stub("threads.update", () => ({ ok: true }));
    // The live thread lost its title (a past buggy spawn passed none).
    host.harness.inspection.sdk.stub("threads.get", (args: { threadId: string }) =>
      makeThreadResponse({
        id: args.threadId,
        status: "idle",
        title: null,
        deletedAt: null,
        archivedAt: null,
        sectionId: "sec_town",
        visibility: "visible",
      }));

    const again = await host.harness.behavior.callRpc("start", { projectId: "proj_town" });
    expect((again as { created: boolean }).created).toBe(false);
    const updates = host.harness.inspection.sdk.callsTo("threads.update");
    const titleUpdate = updates.find(
      (args: unknown[]) => typeof args[0] === "object" && args[0] !== null && "title" in (args[0] as object),
    );
    expect(titleUpdate).toBeDefined();
    expect((titleUpdate![0] as { threadId: string; title: string }).threadId).toBe(started.threadId);
    expect((titleUpdate![0] as { title: string }).title).toBe("Mayor · MyTown");
  });

  it("reports an empty town before setup", async () => {
    const host = await makeHost();
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      sectionId: string | null;
      mayor: unknown | null;
      threads: unknown[];
      rigs: unknown[];
    };
    expect(status.sectionId).toBeNull();
    expect(status.mayor).toBeNull();
    expect(status.threads).toEqual([]);
    expect(status.rigs).toEqual([]);
  });

  it("prints CLI usage and status", async () => {
    const host = await makeHost();
    const help = await host.harness.behavior.runCli([]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("bb madmax sling");
    const status = await host.harness.behavior.runCli(["status", "--json"]);
    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.stdout).threads).toEqual([]);
  });

  it("contributes no tools to unmanaged threads", async () => {
    const host = await makeHost();
    const configuration = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ thread: { id: "thr_someone_elses" } }),
    );
    expect(configuration.tools).toEqual([]);
    expect(configuration.skills).toEqual([]);
  });

  it("starts a Mayor in the Town section", async () => {
    const host = await makeHost();
    const { started } = await startTown(host);
    expect(started.created).toBe(true);

    const spawns = host.harness.inspection.sdk.callsTo("threads.spawn");
    expect(spawns).toHaveLength(1);
    const spawn = spawns[0]![0] as Record<string, unknown>;
    expect(spawn.projectId).toBe("proj_town");
    expect(spawn.title).toBe("Mayor · MyTown");
    expect(spawn.sectionId).toBe("sec_town");
    expect(spawn.visibility).toBe("visible");
    // The marker lets a later start find this thread in bb itself when the
    // town records go stale.
    expect(spawn.pluginMetadata).toEqual({ role: "mayor", town: "proj_town" });
    // Without a resolvable local source, the Mayor falls back to the
    // project's default environment.
    expect(spawn.environment).toEqual({ type: "project-default" });
    expect((spawn.prompt as string)).toContain("You are the Mayor of MyTown");
    expect((spawn.prompt as string)).toContain("this thread stays responsive");
    expect((spawn.prompt as string)).toContain("Never run long-blocking commands");

    const status = (await host.harness.behavior.callRpc("status", null)) as {
      mayor: { threadId: string; role: string; title: string } | null;
    };
    expect(status.mayor?.threadId).toBe(started.threadId);
    expect(status.mayor?.role).toBe("mayor");
  });

  it("returns the existing Mayor instead of starting another", async () => {
    const host = await makeHost();
    const { started: first } = await startTown(host);
    const second = (await host.harness.behavior.callRpc("start", { projectId: "proj_town" })) as {
      threadId: string;
      created: boolean;
    };
    expect(second.created).toBe(false);
    expect(second.threadId).toBe(first.threadId);
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
  });

  it("reports no Mayor when the configured town has none", async () => {
    const host = await makeHost();
    const { started } = await startTown(host);
    // A live Mayor exists in proj_town, but the town now points elsewhere.
    // status must not show the other project's Mayor as the town's.
    await host.harness.behavior.setSettings({ townProject: "proj_other" });
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      townProjectId: string | null;
      mayor: { threadId: string } | null;
      threads: { threadId: string }[];
    };
    expect(status.townProjectId).toBe("proj_other");
    expect(status.mayor).toBeNull();
    // It is still tracked on the roster, just not as this town's Mayor.
    expect(status.threads.some((thread) => thread.threadId === started.threadId)).toBe(true);
  });

  it("treats the later same-millisecond Mayor row as the latest", async () => {
    const host = await makeHost();
    await startTown(host);
    const db = host.bb.storage.database();
    // Drop the project/created_at index so ordering has no incidental
    // tiebreak: only the explicit rowid DESC can pick the later insert.
    db.exec("DROP INDEX IF EXISTS town_threads_project");
    const at = Date.now();
    const insert = db.prepare(
      "INSERT INTO town_threads (thread_id, role, project_id, mayor_thread_id, worker_thread_id, bead_id, tier, title, state, status, active_since, active_cycle, stall_alerted_cycle, created_at, updated_at) " +
        "VALUES (?, 'mayor', 'proj_town', NULL, NULL, NULL, NULL, 'Mayor · MyTown', 'idle', 'idle', NULL, 0, NULL, ?, ?)",
    );
    insert.run("thr_tie_first", at, at);
    insert.run("thr_tie_second", at, at);
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      mayor: { threadId: string } | null;
    };
    // Identical created_at values: the later insert wins deterministically.
    expect(status.mayor?.threadId).toBe("thr_tie_second");
  });

  it("two concurrent starts share one in-process start", async () => {
    const host = await makeHost();
    stubTownStart(host);
    // Both calls race, but the second hits the in-process mayorStarts map and
    // reuses the first decision — this is the same-process dedupe. The
    // cross-process claim is covered separately against the spawn_locks table.
    const [first, second] = (await Promise.all([
      host.harness.behavior.callRpc("start", { projectId: "proj_town" }),
      host.harness.behavior.callRpc("start", { projectId: "proj_town" }),
    ])) as [{ threadId: string; created: boolean }, { threadId: string; created: boolean }];
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
    expect(first.threadId).toBe(second.threadId);
    expect(first.created).toBe(true);
    expect(second.created).toBe(true);
  });

  it("serializes the spawn claim across two database connections", async () => {
    const host = await makeHost();
    const path = host.bb.storage.database().name;
    const firstDb = new Database(path);
    const secondDb = new Database(path);
    try {
      const key = "mayor_spawn_lock:proj_town";
      const first = createSpawnLockStore(firstDb, key);
      const second = createSpawnLockStore(secondDb, key);
      expect(first.tryClaim("first-instance")).toBe(true);
      expect(second.tryClaim("second-instance")).toBe(false);
      // Let the first claim expire, then let a sibling — same pid, different
      // token — retake it.
      firstDb.prepare("UPDATE spawn_locks SET expires_at=? WHERE key=?").run(Date.now() - 1, key);
      expect(second.tryClaim("second-instance", Date.now())).toBe(true);
      // The original holder must not refresh or delete the sibling's claim.
      first.refresh("first-instance");
      first.release("first-instance");
      const held = secondDb.prepare("SELECT token FROM spawn_locks WHERE key=?").get(key) as { token: string };
      expect(held.token).toBe("second-instance");
      second.release("second-instance");
      expect(secondDb.prepare("SELECT * FROM spawn_locks WHERE key=?").get(key)).toBeUndefined();
    } finally {
      firstDb.close();
      secondDb.close();
    }
  });

  it("replaces a Mayor whose thread failed instead of adopting it forever", async () => {
    const host = await makeHost();
    const { started, spawned } = await startTown(host);
    // bb still lists the old thread as a live, non-archived Mayor — but it
    // errored. The lookup must treat it as failed and spawn a replacement.
    const failed = makeThreadResponse({
      id: started.threadId,
      status: "error",
      title: "Mayor · MyTown",
      deletedAt: null,
      archivedAt: null,
    });
    host.harness.inspection.sdk.stub("threads.get", (args: { threadId: string }) =>
      args.threadId === started.threadId
        ? failed
        : makeThreadResponse({ id: args.threadId, status: "starting" }));
    host.harness.inspection.sdk.stub("threads.list", () => [failed]);
    host.harness.inspection.sdk.stub("threads.experimental_listPluginMetadata", () => ({
      threads: [{ threadId: started.threadId, metadata: { role: "mayor", town: "proj_town" } }],
    }));
    host.bb.storage.database()
      .prepare("UPDATE town_threads SET state='failed', status='error' WHERE thread_id=?")
      .run(started.threadId);

    const again = (await host.harness.behavior.callRpc("start", { projectId: "proj_town" })) as {
      threadId: string;
      created: boolean;
    };
    expect(again.created).toBe(true);
    expect(again.threadId).not.toBe(started.threadId);
    expect(spawned).toHaveLength(2);
    expect(spawned[1]).toBe(again.threadId);
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      mayor: { threadId: string } | null;
    };
    expect(status.mayor?.threadId).toBe(again.threadId);
  });

  it("does not stand a healthy replacement down for an errored old Mayor", async () => {
    const host = await makeHost();
    const { started, spawned } = await startTown(host);
    const db = host.bb.storage.database();
    // An older Mayor row that was never retired; its thread later errored.
    const when = Date.now() - 10_000;
    db.prepare(
      "INSERT INTO town_threads (thread_id, role, project_id, mayor_thread_id, worker_thread_id, bead_id, tier, title, state, status, active_since, active_cycle, stall_alerted_cycle, created_at, updated_at) " +
        "VALUES (?, 'mayor', 'proj_town', NULL, NULL, NULL, NULL, 'Mayor · MyTown', 'failed', 'error', NULL, 0, NULL, ?, ?)",
    ).run("thr_old_errored", when, when);
    const errored = (id: string) =>
      makeThreadResponse({ id, status: "error", title: "Mayor · MyTown", deletedAt: null, archivedAt: null });
    host.harness.inspection.sdk.stub("threads.get", (args: { threadId: string }) =>
      args.threadId === "thr_old_errored" || args.threadId === started.threadId
        ? errored(args.threadId)
        : makeThreadResponse({ id: args.threadId, status: "starting" }));
    host.harness.inspection.sdk.stub("threads.list", () => [
      errored("thr_old_errored"),
      errored(started.threadId),
    ]);
    host.harness.inspection.sdk.stub("threads.experimental_listPluginMetadata", () => ({
      threads: [
        { threadId: "thr_old_errored", metadata: { role: "mayor" } },
        { threadId: started.threadId, metadata: { role: "mayor" } },
      ],
    }));
    db.prepare("UPDATE town_threads SET state='failed', status='error' WHERE thread_id=?").run(started.threadId);

    const again = (await host.harness.behavior.callRpc("start", { projectId: "proj_town" })) as {
      threadId: string;
      created: boolean;
    };
    // The errored old Mayor must not count as the survivor: the replacement
    // keeps its thread and stays the town's Mayor.
    expect(again.created).toBe(true);
    expect(again.threadId).not.toBe(started.threadId);
    expect(spawned).toHaveLength(2);
    const archives = host.harness.inspection.sdk.callsTo("threads.archive") as [{ threadId: string }][];
    expect(archives.some((call) => call[0].threadId === again.threadId)).toBe(false);
  });

  it("adopts the thread a claim holder created before recording it", async () => {
    const host = await makeHost();
    stubTownStart(host);
    const holderId = "thr_holder_mayor";
    host.harness.inspection.sdk.stub("threads.list", () => [
      makeThreadResponse({ id: holderId, status: "idle", title: "Mayor · MyTown" }),
    ]);
    host.harness.inspection.sdk.stub("threads.experimental_listPluginMetadata", () => ({
      threads: [{ threadId: holderId, metadata: { role: "mayor", town: "proj_town" } }],
    }));
    // Another process claimed the spawn and has created the thread, but has
    // not written its town_threads row yet. Losing the claim must adopt that
    // thread rather than fail the start.
    host.bb.storage.database()
      .prepare("INSERT INTO spawn_locks (key, pid, token, claimed_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run("mayor_spawn_lock:proj_town", process.pid + 4242, "holder-instance", Date.now(), Date.now() + 60_000);

    const again = (await host.harness.behavior.callRpc("start", { projectId: "proj_town" })) as {
      threadId: string;
      created: boolean;
    };
    expect(again.created).toBe(false);
    expect(again.threadId).toBe(holderId);
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      mayor: { threadId: string } | null;
    };
    expect(status.mayor?.threadId).toBe(holderId);
  });

  it("falls through a claim-loser row that reconcile marks failed and adopts a live Mayor", async () => {
    const host = await makeHost();
    const { started } = await startTown(host);
    const unrecordedId = "thr_unrecorded_live_mayor";
    // The recorded Mayor's bb thread has errored, while a newer Mayor thread
    // exists in bb with no town_threads row. Reconcile must retire the stale
    // row and the loser must adopt the live thread, not return the failed row.
    host.harness.inspection.sdk.stub("threads.get", (args: { threadId: string }) =>
      args.threadId === started.threadId
        ? makeThreadResponse({ id: args.threadId, status: "error", deletedAt: null, archivedAt: null })
        : makeThreadResponse({ id: args.threadId, status: "idle", deletedAt: null, archivedAt: null }));
    host.harness.inspection.sdk.stub("threads.list", () => [
      makeThreadResponse({ id: started.threadId, status: "error", deletedAt: null, archivedAt: null }),
      makeThreadResponse({ id: unrecordedId, status: "idle", deletedAt: null, archivedAt: null }),
    ]);
    host.harness.inspection.sdk.stub("threads.experimental_listPluginMetadata", () => ({
      threads: [
        { threadId: started.threadId, metadata: { role: "mayor", town: "proj_town" } },
        { threadId: unrecordedId, metadata: { role: "mayor", town: "proj_town" } },
      ],
    }));
    host.bb.storage.database()
      .prepare("INSERT INTO spawn_locks (key, pid, token, claimed_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run("mayor_spawn_lock:proj_town", process.pid + 4242, "holder-instance", Date.now(), Date.now() + 60_000);

    const again = (await host.harness.behavior.callRpc("start", { projectId: "proj_town" })) as {
      threadId: string;
      created: boolean;
    };
    expect(again.created).toBe(false);
    expect(again.threadId).toBe(unrecordedId);
    // Only the first start's spawn; the loser adopted instead of spawning.
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
    // The stale row was reconciled to failed before the fall-through.
    const stale = host.bb.storage.database()
      .prepare("SELECT state FROM town_threads WHERE thread_id=?")
      .get(started.threadId) as { state: string };
    expect(stale.state).toBe("failed");
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      mayor: { threadId: string } | null;
    };
    expect(status.mayor?.threadId).toBe(unrecordedId);
  });

  it("a fresh claim from another process blocks the spawn and reuses the live Mayor", async () => {
    const host = await makeHost();
    const { started } = await startTown(host);
    // Another bb process claims the spawn right now — the daemon-restart /
    // config-write reload race. This process must not spawn alongside it.
    const db = host.bb.storage.database();
    db.prepare("INSERT INTO spawn_locks (key, pid, claimed_at, expires_at) VALUES (?, ?, ?, ?)")
      .run("mayor_spawn_lock:proj_town", process.pid + 4242, Date.now(), Date.now() + 60_000);
    const again = (await host.harness.behavior.callRpc("start", { projectId: "proj_town" })) as {
      threadId: string;
      created: boolean;
    };
    expect(again.created).toBe(false);
    expect(again.threadId).toBe(started.threadId);
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
    // The holder's claim is untouched — this process did not release it.
    const claim = db.prepare("SELECT pid FROM spawn_locks WHERE key=?").get("mayor_spawn_lock:proj_town") as { pid: number };
    expect(claim.pid).toBe(process.pid + 4242);
  });

  it("refuses to spawn alongside a claim holder when no Mayor row exists yet", async () => {
    const host = await makeHost();
    stubTownStart(host);
    const db = host.bb.storage.database();
    db.prepare("INSERT INTO spawn_locks (key, pid, claimed_at, expires_at) VALUES (?, ?, ?, ?)")
      .run("mayor_spawn_lock:proj_town", process.pid + 4242, Date.now(), Date.now() + 60_000);
    // Nothing to reuse: the other process holds the claim and no Mayor is
    // recorded yet, so this process declines rather than spawn a duplicate.
    await expect(
      host.harness.behavior.callRpc("start", { projectId: "proj_town" }),
    ).rejects.toThrow(/already starting the Mayor/);
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  });

  it("a stale claim does not block a legitimate spawn", async () => {
    const host = await makeHost();
    stubTownStart(host);
    // A crashed process left its claim behind, long expired.
    const db = host.bb.storage.database();
    db.prepare("INSERT INTO spawn_locks (key, pid, claimed_at, expires_at) VALUES (?, ?, ?, ?)")
      .run("mayor_spawn_lock:proj_town", process.pid + 4242, Date.now() - 120_000, Date.now() - 60_000);
    const started = (await host.harness.behavior.callRpc("start", { projectId: "proj_town" })) as {
      threadId: string;
      created: boolean;
    };
    expect(started.created).toBe(true);
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
    // The claim was retaken for this process and released once the spawn
    // finished — an expired row never wedges the town.
    expect(db.prepare("SELECT * FROM spawn_locks WHERE key=?").get("mayor_spawn_lock:proj_town")).toBeUndefined();
  });

  it("adopts a live Mayor that bb knows about but town_threads lost", async () => {
    const host = await makeHost();
    const { started } = await startTown(host);
    // The town DB lost the Mayor's row (a crash between spawn and record).
    // bb still has the thread, tagged as the Mayor — adopt it, never respawn.
    host.bb.storage.database().prepare("DELETE FROM town_threads WHERE thread_id=?").run(started.threadId);
    host.harness.inspection.sdk.stub("threads.list", () => [
      makeThreadResponse({
        id: started.threadId,
        status: "idle",
        title: "Mayor · MyTown",
        deletedAt: null,
        archivedAt: null,
      }),
    ]);
    host.harness.inspection.sdk.stub("threads.experimental_listPluginMetadata", () => ({
      threads: [{ threadId: started.threadId, metadata: { role: "mayor", town: "proj_town" } }],
    }));
    const listsBefore = host.harness.inspection.sdk.callsTo("threads.list").length;
    const again = (await host.harness.behavior.callRpc("start", { projectId: "proj_town" })) as {
      threadId: string;
      created: boolean;
    };
    expect(again.created).toBe(false);
    expect(again.threadId).toBe(started.threadId);
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
    // The adoption lookup asked bb for this plugin's live threads in the town
    // project. Read the calls made after the first start, not a stale one.
    const lists = host.harness.inspection.sdk
      .callsTo("threads.list")
      .slice(listsBefore) as [{ projectId?: string; archived?: boolean; originPluginId?: string }][];
    expect(lists.length).toBeGreaterThan(0);
    for (const call of lists) {
      expect(call[0]).toMatchObject({ projectId: "proj_town", archived: false, originPluginId: "madmax" });
    }
    // The row is back and the Mayor is live again on the roster.
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      mayor: { threadId: string } | null;
    };
    expect(status.mayor?.threadId).toBe(started.threadId);
  });

  it("gates the Mayor's tools and skill by role", async () => {
    const host = await makeHost();
    const { started } = await startTown(host);
    const configuration = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ thread: { id: started.threadId } }),
    );
    expect(configuration.tools.map((tool: { name: string }) => tool.name)).toEqual(
      expect.arrayContaining(["town_sling", "town_roster"]),
    );
    expect(configuration.skills).toContain("mayor");
    expect(configuration.instructions).toContain("Mayor");
  });

  it("slings a polecat into a managed worktree, parented to the Mayor", async () => {
    const host = await makeHost();
    const { started } = await startTown(host);
    await host.harness.behavior.callAgentTool(
      "town_sling",
      {
        title: "Fix checkout totals",
        mission: "Totals double-count tax; fix and verify with the cart test.",
        successCriteria: ["Cart test passes", "No other call sites changed"],
        tier: "medium",
      },
      { threadId: started.threadId },
    );
    const spawns = host.harness.inspection.sdk.callsTo("threads.spawn");
    expect(spawns).toHaveLength(2);
    const spawn = spawns[1]![0] as Record<string, any>;
    expect(spawn.projectId).toBe("proj_town");
    expect(spawn.title).toBe("Fix checkout totals");
    expect(spawn.permissionMode).toBe("accept-edits");
    expect(spawn.parentThreadId).toBe(started.threadId);
    expect(spawn.lifecycleOwnerThreadId).toBe(started.threadId);
    expect(spawn.parentNotifications).toBe("stuck");
    expect(spawn.pluginMetadata).toMatchObject({ role: "polecat", tier: "medium" });
    expect(spawn.environment).toMatchObject({
      type: "host",
      hostId: "host_1",
      workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
    });
    expect(spawn.reasoningLevel).toBe("high"); // medium tier default
    expect(spawn.prompt).toContain("You work for the town of MyTown");
    expect(spawn.prompt).toContain("## Task");
    expect(spawn.prompt).toContain("Do not open a pull request");

    const roster = await host.harness.behavior.callAgentTool("town_roster", {}, { threadId: started.threadId });
    expect(String(roster)).toContain("Fix checkout totals");
  });

  it("rejects slings into unregistered rig projects", async () => {
    const host = await makeHost();
    const { started } = await startTown(host);
    await expect(
      host.harness.behavior.callAgentTool(
        "town_sling",
        { title: "Work", mission: "Do it", rigProjectId: "proj_not_a_rig" },
        { threadId: started.threadId },
      ),
    ).rejects.toThrow(/not a registered rig/);
  });

  it("routes polecat reports to the Mayor through the outbox", async () => {
    const host = await makeHost();
    const { started, spawned } = await startTown(host);
    await host.harness.behavior.callAgentTool(
      "town_sling",
      { title: "Fix checkout totals", mission: "Fix the totals." },
      { threadId: started.threadId },
    );
    const polecatId = spawned[1]!;

    await host.harness.behavior.callAgentTool(
      "polecat_report",
      { state: "ready", result: "Fixed; cart test passes.", recommendation: "Verify and land." },
      { threadId: polecatId },
    );

    const sends = host.harness.inspection.sdk.callsTo("threads.send");
    const report = sends.find((args: unknown[]) =>
      typeof args[0] === "object" && JSON.stringify(args[0]).includes("Polecat report"),
    );
    expect(report).toBeDefined();
    expect((report![0] as { threadId: string }).threadId).toBe(started.threadId);

    const status = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; state: string }[];
    };
    const polecat = status.threads.find((thread) => thread.threadId === polecatId);
    expect(polecat?.state).toBe("ready");
  });

  it("alerts the Mayor when a polecat fails", async () => {
    const host = await makeHost();
    const { started, spawned } = await startTown(host);
    await host.harness.behavior.callAgentTool(
      "town_sling",
      { title: "Fix checkout totals", mission: "Fix the totals." },
      { threadId: started.threadId },
    );
    const polecatId = spawned[1]!;

    const outcome = await host.harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: polecatId, status: "error" }),
      error: "provider quota exceeded",
    });
    expect(outcome.errors).toEqual([]);

    const sends = host.harness.inspection.sdk.callsTo("threads.send");
    const alert = sends.find((args: unknown[]) =>
      typeof args[0] === "object" && JSON.stringify(args[0]).includes("is failed"),
    );
    expect(alert).toBeDefined();
    expect((alert![0] as { threadId: string }).threadId).toBe(started.threadId);
  });

  it("does not alert the Mayor about stale lifecycle events for an archived thread", async () => {
    const host = await makeHost();
    const { started, spawned } = await startTown(host);
    await host.harness.behavior.callAgentTool(
      "town_sling",
      { title: "Fix checkout totals", mission: "Fix the totals." },
      { threadId: started.threadId },
    );
    const polecatId = spawned[1]!;

    // The thread is archived for real: one alert, and the row goes terminal.
    const archived = await host.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({ id: polecatId, status: "idle", archivedAt: 1_700_000_000_000 }),
    });
    expect(archived.errors).toEqual([]);
    // A late idle event and a duplicate archive event arrive after the
    // thread is already terminal: both are stale and must stay quiet.
    const idle = await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: polecatId, status: "idle" }),
      lastAssistantText: "the tail of a turn that finished before the archive",
    });
    const duplicate = await host.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({ id: polecatId, status: "idle", archivedAt: 1_700_000_000_000 }),
    });
    expect(idle.errors).toEqual([]);
    expect(duplicate.errors).toEqual([]);

    // The terminal state survived the stale events, and the hall recorded
    // the archive exactly once. (The stale transitions wrote no event of
    // their own; the archive alert itself dedupes per active cycle.)
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; state: string }[];
    };
    expect(status.threads.find((thread) => thread.threadId === polecatId)?.state).toBe("archived");
    const hall = (await host.harness.behavior.callRpc("townHall", null)) as {
      events: { kind: string }[];
    };
    expect(hall.events.filter((event) => event.kind === "archived")).toHaveLength(1);

    // The stale idle transition produced no alert of its own.
    const sends = host.harness.inspection.sdk.callsTo("threads.send");
    expect(sends.filter((args: unknown[]) =>
      typeof args[0] === "object" && JSON.stringify(args[0]).includes("is idle."))).toHaveLength(0);
  });

  it("registers and lists rigs, and refuses to double-register as new", async () => {
    const host = await makeHost();
    host.harness.inspection.sdk.stub("projects.get", (args: { projectId: string }) => ({
      id: args.projectId,
      name: "Rig One",
    }));
    const added = (await host.harness.behavior.callRpc("rigAdd", { projectId: "proj_rig" })) as {
      projectId: string;
      name: string;
    };
    expect(added.name).toBe("Rig One");
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      rigs: { projectId: string; name: string }[];
    };
    expect(status.rigs).toEqual([{ projectId: "proj_rig", name: "Rig One", forge: null, registeredAt: expect.any(Number) }]);
    const removed = (await host.harness.behavior.callRpc("rigRemove", { projectId: "proj_rig" })) as {
      removed: boolean;
    };
    expect(removed.removed).toBe(true);
  });

  it("asks where the town should live when starting without one", async () => {
    const host = await makeHost();
    host.harness.inspection.sdk.stub("projects.list", () => [
      { id: "proj_town", name: "MyTown", kind: "standard" },
    ]);
    const result = await host.harness.behavior.runCli(["start"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("where should the town live");
    expect(result.stderr).toContain("MyTown (proj_town)");
    expect(result.stderr).toContain("bb madmax init");
  });

  it("chooseTown persists the town project and starts its Mayor", async () => {
    const host = await makeHost();
    await startTown(host);
    const before = (await host.harness.behavior.callRpc("status", null)) as {
      townProjectId: string | null;
    };
    expect(before.townProjectId).toBe("proj_town"); // via the running Mayor's project

    const chosen = (await host.harness.behavior.callRpc("chooseTown", { projectId: "proj_town" })) as {
      threadId: string;
      created: boolean;
    };
    // A Mayor was already running for proj_town, so the choice reuses it.
    expect(chosen.created).toBe(false);
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      townProjectId: string | null;
      mayor: { threadId: string } | null;
    };
    expect(status.townProjectId).toBe("proj_town");
    expect(status.mayor?.threadId).toBe(chosen.threadId);

    // The town is settled; moving it requires the explicit config command.
    await expect(
      host.harness.behavior.callRpc("chooseTown", { projectId: "proj_elsewhere" }),
    ).rejects.toThrow(/already set/);
  });

  it("createTown bootstraps the folder, seeds town.md, and registers it", async () => {
    const host = await makeHost();
    await startTown(host);
    host.harness.inspection.sdk.stub("files.mkdir", () => ({ ok: true }));
    host.harness.inspection.sdk.stub("files.read", () => {
      throw new Error("ENOENT: no such file");
    });
    host.harness.inspection.sdk.stub("files.write", () => ({ ok: true }));
    host.harness.inspection.sdk.stub("projects.create", (args: { name: string }) => ({
      id: "proj_new_town",
      name: args.name,
      kind: "standard",
      sources: [],
    }));
    const created = (await host.harness.behavior.callRpc("createTown", {
      name: "New Town",
      path: "/tmp/town",
    })) as { projectId: string; threadId: string; created: boolean };
    expect(created.projectId).toBe("proj_new_town");
    expect(created.created).toBe(true);

    const mkdirs = host.harness.inspection.sdk.callsTo("files.mkdir");
    expect(mkdirs).toHaveLength(1);
    expect(mkdirs[0]![0]).toMatchObject({ hostId: "host_1", path: "/tmp/town", recursive: true });

    const writes = host.harness.inspection.sdk.callsTo("files.write");
    expect(writes).toHaveLength(1);
    expect(writes[0]![0]).toMatchObject({ path: "/tmp/town/town.md", contentEncoding: "utf8" });
    expect((writes[0]![0] as { content: string }).content).toContain("# Town rules");

    const createCalls = host.harness.inspection.sdk.callsTo("projects.create");
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]![0]).toMatchObject({
      name: "New Town",
      source: { type: "local_path", hostId: "host_1", path: "/tmp/town" },
    });

    const status = (await host.harness.behavior.callRpc("status", null)) as {
      townProjectId: string | null;
      mayor: { threadId: string } | null;
    };
    expect(status.townProjectId).toBe("proj_new_town");
    expect(status.mayor?.threadId).toBe(created.threadId);
  });

  it("exposes the town's on-disk folder path in status and via the town command", async () => {
    const host = await makeHost();
    const townDir = join(tmpdir(), "madmax-town-folder");
    // The shared startTown helper stubs projects.get without sources, so stub it
    // here to surface the default source's path.
    host.harness.inspection.sdk.stub("threadSections.list", () => []);
    host.harness.inspection.sdk.stub("threadSections.create", () => ({ id: "sec_town", name: "Town" }));
    host.harness.inspection.sdk.stub("hosts.list", () => [{ id: "host_1", status: "connected" }]);
    host.harness.inspection.sdk.stub(
      "projects.get",
      (args: { projectId: string }) => ({
        id: args.projectId,
        name: "MyTown",
        sources: [
          { id: "src_1", projectId: args.projectId, hostId: "host_1", isDefault: true, path: townDir, type: "local_path" },
        ],
      }),
    );
    host.harness.inspection.sdk.stub("threads.spawn", () =>
      makeThreadResponse({ id: "thr_townpath_mayor", status: "starting" }),
    );
    host.harness.inspection.sdk.stub("threads.send", () => ({ ok: true }));

    await host.harness.behavior.callRpc("start", { projectId: "proj_town" });

    const status = (await host.harness.behavior.callRpc("status", null)) as {
      townProjectId: string | null;
      townPath: string | null;
    };
    expect(status.townProjectId).toBe("proj_town");
    expect(status.townPath).toBe(townDir);

    const town = await host.harness.behavior.runCli(["town"]);
    expect(town.exitCode).toBe(0);
    expect(town.stdout.trim()).toBe(townDir);

    const townJson = await host.harness.behavior.runCli(["town", "--json"]);
    expect(JSON.parse(townJson.stdout)).toEqual({ path: townDir });
  });

  it("browseTownDirectories lists only directories from the host", async () => {
    const host = await makeHost();
    host.harness.inspection.sdk.stub("hosts.list", () => [{ id: "host_1", status: "connected" }]);
    host.harness.inspection.sdk.stub("hosts.directory", (args: { path?: string }) => ({
      directory: args.path ?? "/Users/demo",
      parent: args.path ? "/Users" : null,
      roots: ["/"],
      entries: [
        { kind: "directory", name: "zed", path: "/Users/demo/zed" },
        { kind: "file", name: "notes.txt", path: "/Users/demo/notes.txt" },
        { kind: "directory", name: "alpha", path: "/Users/demo/alpha" },
        { kind: "file", name: "town.md", path: "/Users/demo/town.md" },
        { kind: "directory", name: ".hidden", path: "/Users/demo/.hidden" },
      ],
    }));
    const top = (await host.harness.behavior.callRpc("browseTownDirectories", {})) as {
      directory: string;
      directories: { name: string }[];
    };
    expect(top.directory).toBe("/Users/demo");
    expect(top.directories.map((entry) => entry.name)).toEqual([".hidden", "alpha", "zed"]);

    const inside = (await host.harness.behavior.callRpc("browseTownDirectories", {
      path: "/Users/demo/alpha",
    })) as { directory: string; parent: string | null };
    expect(inside.directory).toBe("/Users/demo/alpha");
    expect(inside.parent).toBe("/Users");
    expect(
      host.harness.inspection.sdk.callsTo("hosts.directory")[1]![0],
    ).toMatchObject({ hostId: "host_1", path: "/Users/demo/alpha" });
  });

  it("createTown keeps an existing town.md and expands ~ paths", async () => {
    const host = await makeHost();
    await startTown(host);
    host.harness.inspection.sdk.stub("files.mkdir", () => ({ ok: true }));
    host.harness.inspection.sdk.stub("files.read", () => ({
      content: "# My own rules",
      contentEncoding: "utf8",
    }));
    host.harness.inspection.sdk.stub("files.write", () => ({ ok: true }));
    host.harness.inspection.sdk.stub("projects.create", (args: { name: string }) => ({
      id: "proj_kept_town",
      name: args.name,
      kind: "standard",
      sources: [],
    }));
    await host.harness.behavior.callRpc("createTown", {
      name: "Kept Town",
      path: "~/towns/kept",
    });

    // The owner's rules file is never overwritten.
    expect(host.harness.inspection.sdk.callsTo("files.write")).toHaveLength(0);

    // ~ expands against the server's home, not the caller's cwd.
    const mkdirs = host.harness.inspection.sdk.callsTo("files.mkdir");
    expect(mkdirs[0]![0]).toMatchObject({
      path: resolve(homedir(), "towns/kept"),
      recursive: true,
    });
  });

  // --- Report attachments -------------------------------------------------

  /** Poll until the predicate holds; fail the test when it never does. */
  async function waitForCall(predicate: () => boolean, what: string, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /** Two real evidence files on disk: a picture and a log. */
  async function makeEvidenceFiles() {
    const dir = await mkdtemp(join(tmpdir(), "madmax-evidence-"));
    const image = join(dir, "after.png");
    const log = join(dir, "run.log");
    await writeFile(image, "fake-png-bytes");
    await writeFile(log, "all tests passed\n");
    return { dir, image, log };
  }

  /** Start a town and sling one polecat; returns both thread ids. */
  async function startTownWithPolecat() {
    const host = await makeHost();
    const { started, spawned } = await startTown(host);
    await host.harness.behavior.callAgentTool(
      "town_sling",
      { title: "Restyle the checkout", mission: "Make the totals page match the mock." },
      { threadId: started.threadId },
    );
    return { host, mayorId: started.threadId, polecatId: spawned[1]! };
  }

  it("attaches report images and files to the Mayor's message", async () => {
    const { host, mayorId, polecatId } = await startTownWithPolecat();
    const { image, log } = await makeEvidenceFiles();

    await host.harness.behavior.callAgentTool(
      "polecat_report",
      {
        state: "ready",
        result: "Restyled; before/after attached.",
        // The same path twice must dedupe to a single block.
        images: [image, `  ${image}  `],
        attachments: [log],
      },
      { threadId: polecatId },
    );

    const sends = host.harness.inspection.sdk.callsTo("threads.send");
    const report = sends.find((args: unknown[]) => JSON.stringify(args[0]).includes("Polecat report"));
    expect(report).toBeDefined();
    expect((report![0] as { threadId: string }).threadId).toBe(mayorId);
    const input = (report![0] as { input: unknown[] }).input;
    expect(input[0]).toMatchObject({ type: "text", text: expect.stringContaining("Restyled; before/after attached.") });
    expect(input).toEqual([
      expect.objectContaining({ type: "text" }),
      { type: "localImage", path: image },
      { type: "localFile", path: log, name: "run.log", sizeBytes: Buffer.byteLength("all tests passed\n") },
    ]);
  });

  it("dedupes a path listed in both images and attachments to one image block", async () => {
    const { host, polecatId } = await startTownWithPolecat();
    const { image } = await makeEvidenceFiles();

    await host.harness.behavior.callAgentTool(
      "polecat_report",
      { state: "ready", result: "Done.", images: [image], attachments: [image] },
      { threadId: polecatId },
    );

    const sends = host.harness.inspection.sdk.callsTo("threads.send");
    const report = sends.find((args: unknown[]) => JSON.stringify(args[0]).includes("Polecat report"))!;
    const input = (report[0] as { input: unknown[] }).input;
    expect(input.filter((block) => (block as { type?: string }).type === "localImage")).toHaveLength(1);
    expect(input.filter((block) => (block as { type?: string }).type === "localFile")).toHaveLength(0);
  });

  it("rejects an oversized attachment with a clear error", async () => {
    const { host, polecatId } = await startTownWithPolecat();
    const { dir } = await makeEvidenceFiles();
    const big = join(dir, "huge.log");
    // A sparse file over the 25 MiB per-file cap, written without disk cost.
    const { openSync, closeSync, ftruncateSync } = await import("node:fs");
    const handle = openSync(big, "w");
    try {
      ftruncateSync(handle, 25 * 1024 * 1024 + 1);
    } finally {
      closeSync(handle);
    }

    await expect(
      host.harness.behavior.callAgentTool(
        "polecat_report",
        { state: "ready", result: "Done.", attachments: [big] },
        { threadId: polecatId },
      ),
    ).rejects.toThrow(new RegExp(`attachments: "${escapeRegExp(big)}" is ${25 * 1024 * 1024 + 1} bytes`));
  });

  it("rejects attachments whose combined size exceeds the total limit", async () => {
    const { host, polecatId } = await startTownWithPolecat();
    const { dir } = await makeEvidenceFiles();
    const { openSync, closeSync, ftruncateSync, writeFileSync } = await import("node:fs");
    // Four sparse 25 MiB pictures plus one small log: over the 100 MiB
    // combined cap without writing real bytes to disk.
    const images: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      const path = join(dir, `shot-${index}.png`);
      const handle = openSync(path, "w");
      try {
        ftruncateSync(handle, 25 * 1024 * 1024);
      } finally {
        closeSync(handle);
      }
      images.push(path);
    }
    const log = join(dir, "tiny.log");
    writeFileSync(log, "x");

    await expect(
      host.harness.behavior.callAgentTool(
        "polecat_report",
        { state: "ready", result: "Done.", images, attachments: [log] },
        { threadId: polecatId },
      ),
    ).rejects.toThrow(/combined images\+attachments limit is 104857600 bytes/);
  });

  it("names the underlying stat error instead of calling an unreadable path missing", async () => {
    const { host, polecatId } = await startTownWithPolecat();
    const { dir } = await makeEvidenceFiles();
    const loop = join(dir, "loop");
    const { symlinkSync } = await import("node:fs");
    symlinkSync(loop, loop); // a symlink that points at itself

    await expect(
      host.harness.behavior.callAgentTool(
        "polecat_report",
        { state: "ready", result: "Done.", images: [loop] },
        { threadId: polecatId },
      ),
    ).rejects.toThrow(/could not be read \(ELOOP\)/);
  });

  it("enforces the attachment count and total caps at delivery", async () => {
    const { host, mayorId } = await startTownWithPolecat();
    const { dir } = await makeEvidenceFiles();
    const { openSync, closeSync, ftruncateSync, writeFileSync } = await import("node:fs");
    // A corrupt row may carry more blocks than any report can: 21 small
    // pictures (cap: 20) and five sparse 25 MiB pictures (125 MiB > 100 MiB
    // total). Both must deliver text plus only what the caps allow.
    const many: string[] = [];
    for (let index = 0; index < 21; index += 1) {
      const path = join(dir, `many-${index}.png`);
      writeFileSync(path, "x");
      many.push(path);
    }
    const big: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const path = join(dir, `big-${index}.png`);
      const handle = openSync(path, "w");
      try {
        ftruncateSync(handle, 25 * 1024 * 1024);
      } finally {
        closeSync(handle);
      }
      big.push(path);
    }
    const db = new Database(host.bb.storage.database().name);
    try {
      const insert = db.prepare(
        `INSERT INTO alert_outbox (dedupe_key, target_thread_id, source_thread_id, message, attachments, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      insert.run(
        "count:1",
        mayorId,
        mayorId,
        "Alert with too many attachments",
        JSON.stringify(many.map((path) => ({ type: "localImage", path }))),
        Date.now(),
      );
      insert.run(
        "total:1",
        mayorId,
        mayorId,
        "Alert with attachments over the total",
        JSON.stringify(big.map((path) => ({ type: "localImage", path }))),
        Date.now(),
      );
    } finally {
      db.close();
    }

    host.harness.inspection.sdk.stub("threads.get", (args: { threadId: string }) =>
      makeThreadResponse({ id: args.threadId, status: "idle" }));
    host.harness.inspection.sdk.stub("threads.update", () => ({ ok: true }));
    const { controller, done } = host.harness.behavior.runService("deacon");
    try {
      await waitForCall(
        () => {
          const sent = host.harness.inspection.sdk.callsTo("threads.send").map((args: unknown[]) => JSON.stringify(args[0]));
          return (
            sent.some((payload) => payload.includes("Alert with too many attachments")) &&
            sent.some((payload) => payload.includes("Alert with attachments over the total"))
          );
        },
        "both capped alerts",
      );
    } finally {
      controller.abort();
      await done;
    }

    const sends = host.harness.inspection.sdk.callsTo("threads.send");
    const countAlert = sends.find((args: unknown[]) => JSON.stringify(args[0]).includes("Alert with too many attachments"))!;
    const countInput = (countAlert[0] as { input: { type: string }[] }).input;
    expect(countInput.filter((block) => block.type === "localImage")).toHaveLength(20);
    const totalAlert = sends.find((args: unknown[]) =>
      JSON.stringify(args[0]).includes("Alert with attachments over the total"),
    )!;
    const totalInput = (totalAlert[0] as { input: { type: string }[] }).input;
    expect(totalInput.filter((block) => block.type === "localImage")).toHaveLength(4);
    const warnings = host.harness.inspection.logEntries
      .map((entry: { message: string }) => entry.message)
      .join("\n");
    expect(warnings).toContain("already carries 20 attachments");
    expect(warnings).toContain(`would exceed the ${100 * 1024 * 1024} byte total`);
  });

  it("rejects bad report attachment paths before changing town state", async () => {
    const { host, polecatId } = await startTownWithPolecat();
    const { dir, image } = await makeEvidenceFiles();
    const report = (params: Record<string, unknown>) =>
      host.harness.behavior.callAgentTool("polecat_report", { state: "ready", result: "Done.", ...params }, { threadId: polecatId });

    await expect(report({ images: ["evidence/after.png"] })).rejects.toThrow(
      /images: "evidence\/after\.png" is not an absolute path/,
    );
    await expect(report({ images: [join(dir, "missing.png")] })).rejects.toThrow(
      new RegExp(`images: "${escapeRegExp(join(dir, "missing.png"))}" does not exist`),
    );
    // The directory itself exists but is not a regular file.
    await expect(report({ attachments: [dir] })).rejects.toThrow(
      new RegExp(`attachments: "${escapeRegExp(dir)}" is not a regular file`),
    );

    const status = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; state: string }[];
    };
    const polecat = status.threads.find((thread) => thread.threadId === polecatId);
    expect(polecat?.state).not.toBe("ready");
    // No report text ever reached the Mayor.
    const sends = host.harness.inspection.sdk.callsTo("threads.send");
    expect(sends.filter((args: unknown[]) => JSON.stringify(args[0]).includes("Polecat report"))).toEqual([]);
  });

  it("routes reviewer report attachments to the requesting polecat", async () => {
    const { host, polecatId } = await startTownWithPolecat();
    host.harness.inspection.sdk.stub("threads.get", (args: { threadId: string }) =>
      makeThreadResponse({ id: args.threadId, status: "idle", environmentId: "env_work_1" }));
    await host.harness.behavior.callAgentTool("polecat_request_review", { mode: "lite" }, { threadId: polecatId });

    const status = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; role: string }[];
    };
    const reviewer = status.threads.find((thread) => thread.role === "reviewer")!;
    const { image } = await makeEvidenceFiles();

    await host.harness.behavior.callAgentTool(
      "polecat_report",
      { state: "ready", result: "Verdict: fix the guard clause.", recommendation: "ship", images: [image] },
      { threadId: reviewer.threadId },
    );

    const sends = host.harness.inspection.sdk.callsTo("threads.send");
    const report = sends.find((args: unknown[]) => JSON.stringify(args[0]).includes("Reviewer report"));
    expect(report).toBeDefined();
    expect((report![0] as { threadId: string }).threadId).toBe(polecatId);
    const input = (report![0] as { input: unknown[] }).input;
    expect(input[0]).toMatchObject({ type: "text" });
    expect(input).toContainEqual({ type: "localImage", path: image });
  });

  it("persists report attachments in the outbox and redelivers them on retry", async () => {
    const { host, polecatId } = await startTownWithPolecat();
    const { image, log } = await makeEvidenceFiles();

    // The first delivery attempt fails, so the report stays queued.
    let failSend = true;
    host.harness.inspection.sdk.stub("threads.send", () => {
      if (failSend) throw new Error("Mayor thread unreachable");
      return { ok: true };
    });
    await expect(
      host.harness.behavior.callAgentTool(
        "polecat_report",
        { state: "ready", result: "Restyled; screenshot attached.", images: [image], attachments: [log] },
        { threadId: polecatId },
      ),
    ).rejects.toThrow(/could not be delivered/);

    const db = new Database(host.bb.storage.database().name);
    try {
      const queued = db
        .prepare(`SELECT * FROM alert_outbox WHERE message LIKE '%Polecat report%' AND delivered_at IS NULL`)
        .get() as { attachments: string | null } | undefined;
      expect(queued).toBeDefined();
      expect(JSON.parse(queued!.attachments!)).toEqual([
        { type: "localImage", path: image },
        {
          type: "localFile",
          path: log,
          name: "run.log",
          sizeBytes: Buffer.byteLength("all tests passed\n"),
        },
      ]);
    } finally {
      db.close();
    }

    // The deacon's retry loop delivers the queued alert — attachments and
    // all. The evidence grew a little after it was queued, so the delivered
    // block must carry the live size, not the stale stored one.
    failSend = false;
    const { openSync, closeSync, ftruncateSync } = await import("node:fs");
    const growHandle = openSync(log, "r+");
    try {
      ftruncateSync(growHandle, 200);
    } finally {
      closeSync(growHandle);
    }
    host.harness.inspection.sdk.stub("threads.get", (args: { threadId: string }) =>
      makeThreadResponse({ id: args.threadId, status: "idle" }));
    host.harness.inspection.sdk.stub("threads.update", () => ({ ok: true }));
    const { controller, done } = host.harness.behavior.runService("deacon");
    try {
      await waitForCall(
        () =>
          host.harness.inspection.sdk.callsTo("threads.send").some((args: unknown[]) => {
            const call = args[0] as { input?: unknown[] } | undefined;
            return (
              JSON.stringify(args[0]).includes("Polecat report") &&
              call?.input?.some((block) => (block as { type?: string }).type === "localImage")
            );
          }),
        "the redelivered report",
      );
    } finally {
      controller.abort();
      await done;
    }

    // callsTo also records the failed first attempt; the redelivery is the
    // last send carrying the report text.
    const redelivered = host.harness.inspection.sdk
      .callsTo("threads.send")
      .filter((args: unknown[]) => JSON.stringify(args[0]).includes("Polecat report"))
      .at(-1)!;
    const fileBlock = (redelivered[0] as { input: unknown[] }).input.find(
      (block) => (block as { type?: string }).type === "localFile",
    );
    expect(fileBlock).toMatchObject({ type: "localFile", path: log, name: "run.log", sizeBytes: 200 });

    const retry = new Database(host.bb.storage.database().name);
    try {
      const delivered = retry
        .prepare(`SELECT * FROM alert_outbox WHERE message LIKE '%Polecat report%'`)
        .get() as { delivered_at: number | null; attempts: number } | undefined;
      expect(delivered?.delivered_at).not.toBeNull();
      expect(delivered?.attempts).toBe(2);
    } finally {
      retry.close();
    }
  });

  it("delivers a text-only alert when its stored attachment data is malformed", async () => {
    const { host, mayorId } = await startTownWithPolecat();
    // A row written by a buggy or older writer: attachments are not valid JSON.
    const db = new Database(host.bb.storage.database().name);
    try {
      db.prepare(
        `INSERT INTO alert_outbox (dedupe_key, target_thread_id, source_thread_id, message, attachments, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run("malformed:1", mayorId, mayorId, "Legacy alert with attachments", "{not json", Date.now());
    } finally {
      db.close();
    }

    host.harness.inspection.sdk.stub("threads.get", (args: { threadId: string }) =>
      makeThreadResponse({ id: args.threadId, status: "idle" }));
    host.harness.inspection.sdk.stub("threads.update", () => ({ ok: true }));
    const { controller, done } = host.harness.behavior.runService("deacon");
    try {
      await waitForCall(
        () =>
          host.harness.inspection.sdk.callsTo("threads.send").some((args: unknown[]) =>
            JSON.stringify(args[0]).includes("Legacy alert with attachments"),
          ),
        "the legacy alert",
      );
    } finally {
      controller.abort();
      await done;
    }

    const sends = host.harness.inspection.sdk.callsTo("threads.send");
    const alert = sends.find((args: unknown[]) => JSON.stringify(args[0]).includes("Legacy alert with attachments"))!;
    expect((alert[0] as { input: unknown[] }).input).toHaveLength(1);
    expect((alert[0] as { input: { type: string }[] }).input[0]).toMatchObject({ type: "text" });
    expect(
      host.harness.inspection.logEntries.some((entry: { message: string }) =>
        entry.message.includes("malformed attachment data"),
      ),
    ).toBe(true);
  });

  it("degrades individual attachment problems at delivery instead of failing", async () => {
    const { host, mayorId } = await startTownWithPolecat();
    const { dir, image } = await makeEvidenceFiles();
    const vanished = join(dir, "vanished.png");
    // Two queued rows: one references a file that no longer exists, the
    // other carries a block type delivery does not recognize. Each must
    // still deliver its text and its surviving attachment.
    const db = new Database(host.bb.storage.database().name);
    try {
      const insert = db.prepare(
        `INSERT INTO alert_outbox (dedupe_key, target_thread_id, source_thread_id, message, attachments, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      insert.run(
        "vanished:1",
        mayorId,
        mayorId,
        "Alert with a vanished attachment",
        JSON.stringify([
          { type: "localImage", path: image },
          { type: "localImage", path: vanished },
        ]),
        Date.now(),
      );
      insert.run(
        "unknown:1",
        mayorId,
        mayorId,
        "Alert with an unknown attachment block",
        JSON.stringify([
          // A spoofed stored name must not survive: delivery re-derives it.
          { type: "localFile", path: image, name: "../../spoofed.png" },
          { type: "webImage", url: "https://example.com/x.png" },
        ]),
        Date.now(),
      );
      insert.run(
        "relative:1",
        mayorId,
        mayorId,
        "Alert with a relative attachment path",
        JSON.stringify([{ type: "localImage", path: "evidence/after.png" }]),
        Date.now(),
      );
    } finally {
      db.close();
    }

    host.harness.inspection.sdk.stub("threads.get", (args: { threadId: string }) =>
      makeThreadResponse({ id: args.threadId, status: "idle" }));
    host.harness.inspection.sdk.stub("threads.update", () => ({ ok: true }));
    const { controller, done } = host.harness.behavior.runService("deacon");
    try {
      await waitForCall(
        () => {
          const sent = host.harness.inspection.sdk.callsTo("threads.send").map((args: unknown[]) => JSON.stringify(args[0]));
          return (
            sent.some((payload) => payload.includes("Alert with a vanished attachment")) &&
            sent.some((payload) => payload.includes("Alert with an unknown attachment block")) &&
            sent.some((payload) => payload.includes("Alert with a relative attachment path"))
          );
        },
        "all degraded alerts",
      );
    } finally {
      controller.abort();
      await done;
    }

    const sends = host.harness.inspection.sdk.callsTo("threads.send");
    const vanishedAlert = sends.find((args: unknown[]) =>
      JSON.stringify(args[0]).includes("Alert with a vanished attachment"),
    )!;
    expect((vanishedAlert[0] as { input: { type: string; path?: string }[] }).input).toEqual([
      expect.objectContaining({ type: "text" }),
      { type: "localImage", path: image },
    ]);
    const unknownAlert = sends.find((args: unknown[]) =>
      JSON.stringify(args[0]).includes("Alert with an unknown attachment block"),
    )!;
    expect((unknownAlert[0] as { input: { type: string; path?: string }[] }).input).toEqual([
      expect.objectContaining({ type: "text" }),
      { type: "localFile", path: image, name: "after.png" },
    ]);
    const relativeAlert = sends.find((args: unknown[]) =>
      JSON.stringify(args[0]).includes("Alert with a relative attachment path"),
    )!;
    expect((relativeAlert[0] as { input: unknown[] }).input).toHaveLength(1);
    const warnings = host.harness.inspection.logEntries
      .map((entry: { message: string }) => entry.message)
      .join("\n");
    expect(warnings).toContain(`(${vanished}) is missing`);
    expect(warnings).toContain("not a recognized block");
    expect(warnings).toContain("is not an absolute path");
  });

  it("skips a queued attachment that grew past the size limit before redelivery", async () => {
    const { host, mayorId } = await startTownWithPolecat();
    const { dir } = await makeEvidenceFiles();
    const grown = join(dir, "grown.log");
    const { writeFileSync, openSync, closeSync, ftruncateSync } = await import("node:fs");
    writeFileSync(grown, "small log\n");
    const db = new Database(host.bb.storage.database().name);
    try {
      db.prepare(
        `INSERT INTO alert_outbox (dedupe_key, target_thread_id, source_thread_id, message, attachments, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        "grown:1",
        mayorId,
        mayorId,
        "Alert whose attachment outgrew the limit",
        JSON.stringify([{ type: "localFile", path: grown, name: "grown.log", sizeBytes: 11 }]),
        Date.now(),
      );
    } finally {
      db.close();
    }
    // The file grows past the per-file cap after it was queued.
    const handle = openSync(grown, "r+");
    try {
      ftruncateSync(handle, 25 * 1024 * 1024 + 1);
    } finally {
      closeSync(handle);
    }

    host.harness.inspection.sdk.stub("threads.get", (args: { threadId: string }) =>
      makeThreadResponse({ id: args.threadId, status: "idle" }));
    host.harness.inspection.sdk.stub("threads.update", () => ({ ok: true }));
    const { controller, done } = host.harness.behavior.runService("deacon");
    try {
      await waitForCall(
        () =>
          host.harness.inspection.sdk.callsTo("threads.send").some((args: unknown[]) =>
            JSON.stringify(args[0]).includes("Alert whose attachment outgrew the limit"),
          ),
        "the grown-attachment alert",
      );
    } finally {
      controller.abort();
      await done;
    }

    const sends = host.harness.inspection.sdk.callsTo("threads.send");
    const alert = sends.find((args: unknown[]) =>
      JSON.stringify(args[0]).includes("Alert whose attachment outgrew the limit"),
    )!;
    expect((alert[0] as { input: unknown[] }).input).toHaveLength(1);
    expect(
      host.harness.inspection.logEntries.some((entry: { message: string }) =>
        entry.message.includes(`over the ${25 * 1024 * 1024} byte limit`),
      ),
    ).toBe(true);
  });
});

describe.skipIf(!bdAvailable)("madmax ledger (real bd)", () => {
  const hosts: ReturnType<typeof createFakePluginHost>[] = [];

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose();
  });

  async function bdList(dir: string): Promise<Bead[]> {
    const { stdout } = await execFileAsync("bd", ["-C", dir, "list", "--all", "--json"], {
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as Bead[];
    return Array.isArray(parsed) ? parsed : (parsed as unknown as { issues: Bead[] }).issues;
  }

  type ShownBead = Bead & {
    dependencies?: { id?: string; dependency_type?: string }[];
  };

  async function bdShow(dir: string, id: string): Promise<ShownBead> {
    const { stdout } = await execFileAsync("bd", ["-C", dir, "show", id, "--json"], {
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return (JSON.parse(stdout) as ShownBead[])[0]!;
  }

  /** A fake host whose town project sources a real, bd-initialized temp dir. */
  async function makeLedgerHost() {
    const host = createFakePluginHost({ pluginId: "madmax", agentSkillIds: ["mayor", "polecat"] });
    hosts.push(host);
    await plugin(host.bb);
    const dir = await mkdtemp(join(tmpdir(), "madmax-ledger-"));
    await execFileAsync("bd", ["init"], { cwd: dir, timeout: 120_000 });
    await execFileAsync("bd", ["config", "set", "status.custom", "review"], { cwd: dir, timeout: 60_000 });
    host.harness.inspection.sdk.stub("threadSections.list", () => []);
    host.harness.inspection.sdk.stub("threadSections.create", () => ({ id: "sec_town", name: "Town" }));
    host.harness.inspection.sdk.stub("projects.get", (args: { projectId: string }) => ({
      id: args.projectId,
      name: args.projectId === "proj_rig" ? "authify" : "MyTown",
      kind: "standard",
      gitRemoteUrl: null,
      createdAt: 0,
      updatedAt: 0,
      sources: [
        {
          id: "src_1", projectId: args.projectId, hostId: "host_1",
          isDefault: true, path: dir, type: "local_path", createdAt: 0, updatedAt: 0,
        },
      ],
    }));
    host.harness.inspection.sdk.stub("hosts.list", () => [{ id: "host_1", status: "connected" }]);
    let counter = 0;
    host.harness.inspection.sdk.stub("threads.spawn", () =>
      makeThreadResponse({ id: `thr_ledger_${counter++}`, status: "starting" }));
    host.harness.inspection.sdk.stub("threads.send", () => ({ ok: true }));
    host.harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
    host.harness.inspection.sdk.stub("threads.get", (args: { threadId: string }) =>
      makeThreadResponse({ id: args.threadId, status: "idle", environmentId: "env_work_1" }));
    await host.harness.behavior.setSettings({ townProject: "proj_town" });
    const started = (await host.harness.behavior.callRpc("start", { projectId: "proj_town" })) as {
      threadId: string;
      created: boolean;
    };
    return { host, dir, mayorId: started.threadId };
  }

  /** Poll until the predicate holds; fail the test when it never does. */
  async function waitFor(predicate: () => boolean, what: string, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /** Re-stub threads.get so one thread reads busy; every other thread idle. */
  function stubActiveThread(host: ReturnType<typeof createFakePluginHost>, threadId: string) {
    host.harness.inspection.sdk.stub("threads.update", () => ({ ok: true }));
    host.harness.inspection.sdk.stub("threads.get", (args: { threadId: string }) =>
      makeThreadResponse({
        id: args.threadId,
        status: args.threadId === threadId ? "active" : "idle",
        sectionId: "sec_town",
        visibility: "visible",
        environmentId: "env_work_1",
      }));
  }

  it("the Mayor runs directly in the town checkout, never a worktree", async () => {
    const { host, dir } = await makeLedgerHost();
    const spawns = host.harness.inspection.sdk.callsTo("threads.spawn");
    const mayorSpawn = spawns[0]![0] as Record<string, unknown>;
    expect(mayorSpawn.environment).toEqual({
      type: "host",
      hostId: "host_1",
      workspace: { type: "unmanaged", path: dir },
    });
    expect(String(mayorSpawn.prompt)).toContain("You run directly in the town checkout");
  });

  it("town_convoy creates an epic with labeled, ordered beads", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    const result = await host.harness.behavior.callAgentTool(
      "town_convoy",
      {
        goal: "Ship auth",
        description: "Auth for the app",
        rig: "authify",
        beads: [
          { title: "Add login endpoint", description: "D1: build the endpoint; done-when tests pass.", priority: 1 },
          { title: "Wire session middleware", description: "D2: wire sessions; done-when refresh works.", dependsOn: [0] },
        ],
      },
      { threadId: mayorId },
    );
    expect(String(result)).toContain("Convoy created");

    const issues = await bdList(dir);
    const epic = issues.find((issue) => issue.issue_type === "epic");
    const first = issues.find((issue) => issue.title === "Add login endpoint");
    const second = issues.find((issue) => issue.title === "Wire session middleware");
    expect(epic?.title).toBe("Ship auth");
    expect(first?.parent).toBe(epic?.id);
    expect(second?.parent).toBe(epic?.id);
    expect(first?.labels).toContain("authify");
    expect(second?.labels).toContain("authify");

    // show --json expands dependencies to full issues keyed by id; the
    // parent-child edge points at the epic, so a match on bead 1's id is
    // the blocked-by edge town_convoy created.
    const shown = await bdShow(dir, second!.id);
    expect(shown.dependencies?.some((dep) => dep.id === first!.id)).toBe(true);
  });

  it("slinging a bead claims it, routes by rig label, and links the thread", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    await host.harness.behavior.callRpc("rigAdd", { projectId: "proj_rig" });
    await host.harness.behavior.callAgentTool(
      "town_convoy",
      {
        goal: "Ship auth",
        beads: [{ title: "Add login endpoint", description: "D1: build it.", rig: "authify" }],
      },
      { threadId: mayorId },
    );
    const bead = (await bdList(dir)).find((issue) => issue.title === "Add login endpoint")!;

    const ready = await host.harness.behavior.callAgentTool("town_ready", {}, { threadId: mayorId });
    expect(String(ready)).toContain("Add login endpoint");

    await host.harness.behavior.callAgentTool(
      "town_sling",
      { beadId: bead.id, tier: "small" },
      { threadId: mayorId },
    );

    // The authify label routed the polecat into the registered rig project.
    const spawns = host.harness.inspection.sdk.callsTo("threads.spawn");
    const polecatSpawn = spawns[spawns.length - 1]![0] as Record<string, unknown>;
    expect(polecatSpawn.title).toBe("Add login endpoint");
    expect(polecatSpawn.projectId).toBe("proj_rig");
    expect((polecatSpawn.pluginMetadata as Record<string, unknown>).beadId).toBe(bead.id);
    // The bead id travels in metadata only — never in the brief text, and
    // the brief forbids town vocabulary in delivered artifacts.
    expect(polecatSpawn.prompt).not.toContain(bead.id);
    expect(polecatSpawn.prompt).toContain("Do not mention the town, the Mayor, polecats, beads, or internal ids");

    // The bead is claimed by the town.
    const shown = await bdShow(dir, bead.id);
    expect(shown.status).toBe("in_progress");
    expect((shown as unknown as { assignee?: string }).assignee ?? shown.assignee).toBeTruthy();

    const status = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; beadId: string | null }[];
      ledger: { initialized: boolean; inProgress: number } | null;
    };
    const polecat = status.threads.find((thread) => thread.role !== "mayor");
    expect(polecat?.beadId).toBe(bead.id);
    expect(status.ledger?.initialized).toBe(true);
    expect(status.ledger?.inProgress).toBe(1);
  });

  it("townHall shows the board with linked threads and a newest-first feed", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    await host.harness.behavior.callAgentTool(
      "town_convoy",
      {
        goal: "Ship auth",
        beads: [
          { title: "Add login endpoint", description: "D1: build it." },
          { title: "Wire sessions", description: "D2: wire it.", dependsOn: [0] },
        ],
      },
      { threadId: mayorId },
    );
    const first = (await bdList(dir)).find((issue) => issue.title === "Add login endpoint")!;
    await host.harness.behavior.callAgentTool("town_sling", { beadId: first.id }, { threadId: mayorId });

    const hall = (await host.harness.behavior.callRpc("townHall", null)) as TownHallShape;
    expect(hall.convoys).toHaveLength(1);
    expect(hall.convoys[0]!.title).toBe("Ship auth");
    const beads = hall.convoys[0]!.beads;
    expect(beads.map((bead) => bead.title)).toEqual(["Add login endpoint", "Wire sessions"]);
    // Bead 1 is claimed by a running polecat; bead 2 is blocked by it.
    expect(beads[0]!.threadId).not.toBeNull();
    expect(beads[0]!.threadState).toBe("starting");
    expect(beads[0]!.ready).toBe(false);
    expect(beads[1]!.ready).toBe(false);
    expect(beads[1]!.threadId).toBeNull();

    // The feed is newest-first and carries the whole story so far.
    const kinds = hall.events.map((event) => event.kind);
    expect(kinds).toContain("mayor");
    expect(kinds).toContain("convoy");
    expect(kinds).toContain("sling");
    expect(kinds.indexOf("sling")).toBeLessThan(kinds.indexOf("convoy"));
    expect(kinds.indexOf("convoy")).toBeLessThan(kinds.indexOf("mayor"));

    // Loose beads section is empty when everything is parented.
    expect(hall.looseBeads).toHaveLength(0);
  });

  it("reports land on the bead; completion closes it", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    await host.harness.behavior.callAgentTool(
      "town_convoy",
      { goal: "Ship auth", beads: [{ title: "Add login endpoint", description: "D1: build it." }] },
      { threadId: mayorId },
    );
    const bead = (await bdList(dir)).find((issue) => issue.title === "Add login endpoint")!;
    await host.harness.behavior.callAgentTool("town_sling", { beadId: bead.id }, { threadId: mayorId });
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(2); // mayor + polecat
    const statusAfter = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; role: string; beadId: string | null }[];
    };
    const polecat = statusAfter.threads.find((thread) => thread.role === "polecat")!;
    expect(polecat.beadId).toBe(bead.id);

    await host.harness.behavior.callAgentTool(
      "polecat_report",
      { state: "ready", result: "Fixed; cart test passes.", recommendation: "Verify and land." },
      { threadId: polecat.threadId },
    );

    const afterReport = await bdList(dir);
    const commented = afterReport.find((issue) => issue.id === bead.id)!;
    expect(commented.comment_count ?? 0).toBeGreaterThan(0);
    expect(commented.status).toBe("in_progress"); // reports do not close beads

    const completed = await host.harness.behavior.callAgentTool(
      "town_complete",
      { threadId: polecat.threadId, result: "Verified: tests green." },
      { threadId: mayorId },
    );
    expect(String(completed)).toContain("closed in the ledger");
    expect(String(completed)).toContain("archived");
    const archiveCalls = host.harness.inspection.sdk.callsTo("threads.archive");
    expect(archiveCalls.some((call) => (call[0] as { threadId: string }).threadId === polecat.threadId)).toBe(true);

    const afterComplete = await bdList(dir);
    const closed = afterComplete.find((issue) => issue.id === bead.id)!;
    expect(closed.status).toBe("closed");
  });

  it("town_complete refuses to archive while a reviewer is still running", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    const polecatId = await slingFirstBead(host, dir, mayorId);

    // Polecat requests its own review — the reviewer is now in flight.
    await host.harness.behavior.callAgentTool(
      "polecat_request_review",
      { mode: "lite" },
      { threadId: polecatId },
    );

    const completed = await host.harness.behavior.callAgentTool(
      "town_complete",
      { threadId: polecatId, result: "Work verified; archiving is unsafe mid-review." },
      { threadId: mayorId },
    );
    expect(String(completed)).toContain("reviewer");
    const archiveCalls = host.harness.inspection.sdk.callsTo("threads.archive");
    expect(archiveCalls.some((call) => (call[0] as { threadId: string }).threadId === polecatId)).toBe(false);
  });

  /** A real git worktree with a bare origin, a polecat branch, and uncommitted work. */
  async function makeWorktree() {
    const worktree = await mkdtemp(join(tmpdir(), "madmax-worktree-"));
    const origin = await mkdtemp(join(tmpdir(), "madmax-origin-"));
    const git = (args: string[]) => execFileAsync("git", args, { cwd: worktree, timeout: 30_000 });
    await execFileAsync("git", ["init", "--bare", "-b", "main", origin], { timeout: 30_000 });
    await git(["init", "-b", "main"]);
    await git(["config", "user.email", "town@test"]);
    await git(["config", "user.name", "Town Test"]);
    await git(["remote", "add", "origin", origin]);
    await writeFile(join(worktree, "README.md"), "town\n");
    await git(["add", "-A"]);
    await git(["commit", "-m", "init"]);
    await git(["push", "-u", "origin", "main"]);
    await git(["checkout", "-b", "bb/polecat-1"]);
    await writeFile(join(worktree, "fix.txt"), "fixed\n");
    await git(["add", "-A"]);
    await git(["commit", "-m", "polecat work"]);
    await writeFile(join(worktree, "fix.txt"), "fixed\nplus uncommitted polish\n");
    return { worktree, origin };
  }

  /** Create a one-bead convoy, sling it, and return the worker's thread id. */
  async function slingFirstBead(host: Host["host"], dir: string, mayorId: string, title = "Add login endpoint") {
    await host.harness.behavior.callAgentTool(
      "town_convoy",
      { goal: "Ship auth", beads: [{ title, description: "D1: build it." }] },
      { threadId: mayorId },
    );
    const bead = (await bdList(dir)).find((issue) => issue.title === title)!;
    await host.harness.behavior.callAgentTool(
      "town_sling",
      { beadId: bead.id, tier: "small" },
      { threadId: mayorId },
    );
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; role: string }[];
    };
    return status.threads.find((thread) => thread.role === "polecat")!.threadId;
  }

  it("town_review commissions a read-only reviewer in the worker's worktree", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    const polecatId = await slingFirstBead(host, dir, mayorId);

    const review = await host.harness.behavior.callAgentTool(
      "town_review",
      { threadId: polecatId, focus: "error handling" },
      { threadId: mayorId },
    );
    expect(String(review)).toContain("Started");

    const spawns = host.harness.inspection.sdk.callsTo("threads.spawn");
    const reviewerSpawn = spawns[spawns.length - 1]![0] as Record<string, unknown>;
    expect(reviewerSpawn.environment).toEqual({ type: "reuse", environmentId: "env_work_1" });
    expect(reviewerSpawn.pluginMetadata).toMatchObject({ role: "reviewer" });
    expect(reviewerSpawn.title).toBe("Review · Add login endpoint");

    // A second review request dedupes to the existing reviewer.
    await host.harness.behavior.callAgentTool("town_review", { threadId: polecatId }, { threadId: mayorId });
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(spawns.length);

    // The reviewer is role-gated like a polecat: report tool only.
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; role: string }[];
    };
    const reviewer = status.threads.find((thread) => thread.role === "reviewer")!;
    const configuration = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ thread: { id: reviewer.threadId } }),
    );
    expect(configuration.tools.map((tool: { name: string }) => tool.name)).toEqual(["polecat_report"]);
    expect(configuration.skills).toContain("polecat");
  });

  it("town_verify gathers evidence; town_land commits, pushes, and moves the bead to review", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    const { worktree, origin } = await makeWorktree();
    host.harness.inspection.sdk.stub("environments.get", () => ({
      id: "env_work_1",
      path: worktree,
      branchName: "bb/polecat-1",
      hostId: "host_1",
      isGitRepo: true,
      isWorktree: true,
      name: null,
    }));
    const polecatId = await slingFirstBead(host, dir, mayorId);

    const evidence = String(
      await host.harness.behavior.callAgentTool("town_verify", { threadId: polecatId }, { threadId: mayorId }),
    );
    expect(evidence).toContain("Worktree:");
    expect(evidence).toContain("bb/polecat-1");
    expect(evidence).toContain("fix.txt"); // the uncommitted polish shows up

    const landed = String(
      await host.harness.behavior.callAgentTool("town_land", { threadId: polecatId }, { threadId: mayorId }),
    );
    expect(landed).toContain("bb/polecat-1 pushed to origin");
    expect(landed).toContain("uncommitted work committed");

    // The commit the town wrote in the rig carries no town vocabulary.
    const lastCommit = await execFileAsync("git", ["-C", worktree, "log", "-1", "--format=%s"]);
    expect(lastCommit.stdout.trim()).toBe("Add login endpoint");
    expect(lastCommit.stdout).not.toMatch(/bead|polecat|mayor|town/i);

    // The origin received the branch.
    const remote = await execFileAsync("git", ["-C", origin, "branch", "--list", "bb/polecat-1"]);
    expect(remote.stdout.trim()).toBe("bb/polecat-1");

    // The worktree is clean after landing.
    const clean = await execFileAsync("git", ["-C", worktree, "status", "--porcelain"]);
    expect(clean.stdout.trim()).toBe("");

    // The bead sits in review with the landing recorded.
    const issues = await bdList(dir);
    const bead = issues.find((issue) => issue.title === "Add login endpoint")!;
    expect(bead.status).toBe("review");
    expect(bead.comment_count ?? 0).toBeGreaterThan(0);
  });

  it("town_create_rig clones a repo, registers it, and slings route into it", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    const { origin } = await makeWorktree();
    host.harness.inspection.sdk.stub("projects.create", (args: { name: string }) => ({
      id: "proj_cloned_rig",
      name: args.name,
      kind: "standard",
      sources: [],
    }));
    const rigName = origin.split("/").pop()!;

    // In production the bb project carries the cloned repo's name; mirror
    // that in the stub so registration and label routing resolve the rig.
    host.harness.inspection.sdk.stub("projects.get", (args: { projectId: string }) => ({
      id: args.projectId,
      name: args.projectId === "proj_cloned_rig" ? rigName : args.projectId === "proj_rig" ? "authify" : "MyTown",
      kind: "standard",
      gitRemoteUrl: null,
      createdAt: 0,
      updatedAt: 0,
      sources: [
        {
          id: "src_1", projectId: args.projectId, hostId: "host_1",
          isDefault: true, path: dir, type: "local_path", createdAt: 0, updatedAt: 0,
        },
      ],
    }));

    const result = await host.harness.behavior.callAgentTool(
      "town_create_rig",
      { gitUrl: origin },
      { threadId: mayorId },
    );
    expect(String(result)).toContain(`Rig “${rigName}” is ready`);

    // The clone really happened, inside the town's rigs/ directory.
    const rigPath = join(dir, "rigs", rigName);
    expect(existsSync(join(rigPath, ".git"))).toBe(true);
    expect(existsSync(join(rigPath, "README.md"))).toBe(true);

    // It was registered as a bb project from the local path, and as a rig.
    const createCalls = host.harness.inspection.sdk.callsTo("projects.create");
    expect(createCalls[createCalls.length - 1]![0]).toMatchObject({
      name: rigName,
      source: { type: "local_path", hostId: "host_1", path: rigPath },
    });
    const hall = (await host.harness.behavior.callRpc("townHall", null)) as {
      status: { rigs: { projectId: string }[] };
      events: { kind: string }[];
    };
    expect(hall.status.rigs.some((rig) => rig.projectId === "proj_cloned_rig")).toBe(true);
    expect(hall.events.some((event) => event.kind === "rig")).toBe(true);

    // And a bead tagged with the rig label routes there automatically.
    await host.harness.behavior.callAgentTool(
      "town_convoy",
      { goal: "Fix the thing", beads: [{ title: "Fix it", description: "D1.", rig: rigName }] },
      { threadId: mayorId },
    );
    const bead = (await bdList(dir)).find((issue) => issue.title === "Fix it")!;
    await host.harness.behavior.callAgentTool(
      "town_sling",
      { beadId: bead.id },
      { threadId: mayorId },
    );
    const spawns = host.harness.inspection.sdk.callsTo("threads.spawn");
    const slingSpawn = spawns[spawns.length - 1]![0] as Record<string, unknown>;
    expect(slingSpawn.projectId).toBe("proj_cloned_rig");
  });

  it("town_review full mode spawns one reviewer per lens with the phased contract", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    const polecatId = await slingFirstBead(host, dir, mayorId);

    const result = await host.harness.behavior.callAgentTool(
      "town_review",
      {
        threadId: polecatId,
        mode: "full",
        persona: "a seasoned, high-level Elixir/Phoenix software engineer",
        criteria: ["security", "performance"],
      },
      { threadId: mayorId },
    );
    expect(String(result)).toContain("Started");
    expect(String(result)).toContain("Review · Add login endpoint · security");
    expect(String(result)).toContain("Review · Add login endpoint · performance");

    const spawns = host.harness.inspection.sdk.callsTo("threads.spawn");
    const reviewerSpawns = spawns.slice(-2).map((args) => args[0] as Record<string, unknown>);
    for (const spawn of reviewerSpawns) {
      const prompt = spawn.prompt as string;
      expect(prompt).toContain("a seasoned, high-level Elixir/Phoenix software engineer");
      expect(prompt).toContain("Phase 1 — Find");
      expect(prompt).toContain("Phase 2 — Verify");
      expect(prompt).toContain("Phase 3 — Report");
      expect(prompt).toContain("[HIGH]");
      expect(prompt).toContain("Do not modify files");
      expect(spawn.environment).toEqual({ type: "reuse", environmentId: "env_work_1" });
    }
    expect((reviewerSpawns[0]!.prompt as string)).toContain("Your lens: security");
    expect((reviewerSpawns[1]!.prompt as string)).toContain("Your lens: performance");
  });

  it("town_pr_review mints a dedicated bead and spawns PR reviewers in the rig", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    const { origin } = await makeWorktree();
    const rigName = origin.split("/").pop()!;
    host.harness.inspection.sdk.stub("projects.get", (args: { projectId: string }) => ({
      id: args.projectId,
      name: args.projectId === "proj_cloned_rig" ? rigName : "MyTown",
      kind: "standard",
      gitRemoteUrl: null,
      createdAt: 0,
      updatedAt: 0,
      sources: [
        {
          id: "src_1", projectId: args.projectId, hostId: "host_1",
          isDefault: true, path: dir, type: "local_path", createdAt: 0, updatedAt: 0,
        },
      ],
    }));
    host.harness.inspection.sdk.stub("projects.create", (args: { name: string }) => ({
      id: "proj_cloned_rig",
      name: args.name,
      kind: "standard",
      sources: [],
    }));

    const result = await host.harness.behavior.callAgentTool(
      "town_pr_review",
      { gitUrl: origin, prNumber: 7, mode: "full", criteria: ["security", "quality"] },
      { threadId: mayorId },
    );
    expect(String(result)).toContain("#7");

    // A dedicated bead exists for the review task, tagged with the rig.
    const issues = await bdList(dir);
    const bead = issues.find((issue) => issue.title === `Review PR #7 of ${rigName}`)!;
    expect(bead.labels).toContain(rigName);

    // Two lens reviewers spawned in the rig project, each linked to the bead.
    const spawns = host.harness.inspection.sdk.callsTo("threads.spawn");
    const reviewerSpawns = spawns.slice(-2).map((args) => args[0] as Record<string, unknown>);
    for (const spawn of reviewerSpawns) {
      expect(spawn.projectId).toBe("proj_cloned_rig");
      expect((spawn.pluginMetadata as Record<string, unknown>).beadId).toBe(bead.id);
      expect(spawn.environment).toMatchObject({
        type: "host",
        workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
      });
      const prompt = spawn.prompt as string;
      expect(prompt).toContain("git fetch origin refs/pull/7/head");
      expect(prompt).toContain("git checkout -b review-pr-7 FETCH_HEAD");
      expect(prompt).toContain("Do not modify files");
    }

    // The reviewer threads carry the bead, so their reports land on it.
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; role: string; beadId: string | null; title: string }[];
    };
    const reviewers = status.threads.filter((thread) => thread.title.startsWith("PR review"));
    expect(reviewers).toHaveLength(2);
    for (const reviewer of reviewers) {
      expect(reviewer.beadId).toBe(bead.id);
    }
  });

  it("does not alert the Mayor when a running thread's review bead was never claimed", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    await host.harness.behavior.callRpc("rigAdd", { projectId: "proj_rig", forge: "gh" });
    // Commission a PR review: the review bead is filed open and never claimed.
    await host.harness.behavior.callAgentTool(
      "town_pr_review",
      { rigProjectId: "proj_rig", prNumber: 7 },
      { threadId: mayorId },
    );
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; title: string; beadId: string | null }[];
    };
    const reviewer = status.threads.find((thread) => thread.title.startsWith("PR review"))!;
    expect(reviewer.beadId).toBeTruthy();
    const bead = await bdShow(dir, reviewer.beadId!);
    expect(bead.status).toBe("open");
    // The reviewer thread is running: reconcile marks it active this cycle.
    stubActiveThread(host, reviewer.threadId);

    const { controller, done } = host.harness.behavior.runService("deacon");
    await waitFor(
      () => host.harness.inspection.logEntries.some((entry) => entry.message.includes(reviewer.beadId!)),
      "the deacon to note the unclaimable bead",
    );
    controller.abort();
    await done;

    // bd refuses to heartbeat an open bead, and that is expected: no lease
    // event, no Mayor alert — the reviewer thread keeps running.
    const hall = (await host.harness.behavior.callRpc("townHall", null)) as { events: { kind: string }[] };
    expect(hall.events.filter((event) => event.kind === "lease")).toEqual([]);
    const sends = host.harness.inspection.sdk.callsTo("threads.send");
    expect(sends.filter((args: unknown[]) => JSON.stringify(args[0]).includes("claim lease"))).toEqual([]);
  });

  it("still alerts the Mayor when a claimed bead is closed while its thread runs", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    await host.harness.behavior.callAgentTool(
      "town_sling",
      { title: "Fix checkout totals", mission: "Fix the totals." },
      { threadId: mayorId },
    );
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; role: string; beadId: string | null }[];
    };
    const polecat = status.threads.find((thread) => thread.role !== "mayor")!;
    expect(polecat.beadId).toBeTruthy();
    // Close the bead behind the running thread's back.
    await execFileAsync("bd", ["-C", dir, "close", polecat.beadId!], { timeout: 60_000 });
    stubActiveThread(host, polecat.threadId);

    const { controller, done } = host.harness.behavior.runService("deacon");
    await waitFor(
      () => host.harness.inspection.sdk.callsTo("threads.send").some((args: unknown[]) =>
        JSON.stringify(args[0]).includes("claim lease")),
      "the lease alert",
    );
    controller.abort();
    await done;

    const hall = (await host.harness.behavior.callRpc("townHall", null)) as { events: { kind: string }[] };
    expect(hall.events.filter((event) => event.kind === "lease")).toHaveLength(1);
    const sends = host.harness.inspection.sdk.callsTo("threads.send");
    const alert = sends.find((args: unknown[]) => JSON.stringify(args[0]).includes("claim lease"))!;
    expect((alert[0] as { threadId: string }).threadId).toBe(mayorId);
  });

  it("retries a transient heartbeat error before deciding the lease is lost", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    await host.harness.behavior.callAgentTool(
      "town_sling",
      { title: "Fix checkout totals", mission: "Fix the totals." },
      { threadId: mayorId },
    );
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; role: string; beadId: string | null }[];
    };
    const polecat = status.threads.find((thread) => thread.role !== "mayor")!;
    expect(polecat.beadId).toBeTruthy();
    // The bead is claimed; the first heartbeat attempt cannot even resolve
    // the ledger directory (a transient transport failure), then recovers.
    const projectsBefore = host.harness.inspection.sdk.callsTo("projects.get").length;
    let failNext = true;
    host.harness.inspection.sdk.stub("projects.get", (args: { projectId: string }) => {
      if (failNext) {
        failNext = false;
        throw new Error("transient projects.get failure");
      }
      return {
        id: args.projectId,
        name: args.projectId === "proj_rig" ? "authify" : "MyTown",
        kind: "standard",
        gitRemoteUrl: null,
        createdAt: 0,
        updatedAt: 0,
        sources: [
          {
            id: "src_1", projectId: args.projectId, hostId: "host_1",
            isDefault: true, path: dir, type: "local_path", createdAt: 0, updatedAt: 0,
          },
        ],
      };
    });
    stubActiveThread(host, polecat.threadId);

    const { controller, done } = host.harness.behavior.runService("deacon");
    await waitFor(
      () => host.harness.inspection.sdk.callsTo("projects.get").length >= projectsBefore + 2,
      "the heartbeat retry",
    );
    controller.abort();
    await done;

    // The retry refreshed the lease: no lease event, no Mayor alert.
    const hall = (await host.harness.behavior.callRpc("townHall", null)) as { events: { kind: string }[] };
    expect(hall.events.filter((event) => event.kind === "lease")).toEqual([]);
    const sends = host.harness.inspection.sdk.callsTo("threads.send");
    expect(sends.filter((args: unknown[]) => JSON.stringify(args[0]).includes("claim lease"))).toEqual([]);
  });

  it("town_buzzard and town_imperator dispatch patrols with role briefs", async () => {
    const { host, mayorId } = await makeLedgerHost();
    await host.harness.behavior.callRpc("rigAdd", { projectId: "proj_rig", forge: "gh" });

    const buzzard = await host.harness.behavior.callAgentTool(
      "town_buzzard",
      { rigProjectId: "proj_rig", includeUnmaintained: true },
      { threadId: mayorId },
    );
    expect(String(buzzard)).toContain("Buzzard dispatched to authify");
    let spawns = host.harness.inspection.sdk.callsTo("threads.spawn");
    const buzzardSpawn = spawns[spawns.length - 1]![0] as Record<string, unknown>;
    expect(buzzardSpawn.role ?? (buzzardSpawn.pluginMetadata as Record<string, string>).role).toBe("buzzard");
    let prompt = buzzardSpawn.prompt as string;
    expect(prompt).toContain("You are a Buzzard");
    expect(prompt).toContain("gh pr create --draft");
    expect(prompt).toContain("Never open a ready (non-draft) pull request");
    expect(prompt).toContain("Unmaintained dependencies");

    const imperator = await host.harness.behavior.callAgentTool(
      "town_imperator",
      { rigProjectId: "proj_rig" },
      { threadId: mayorId },
    );
    expect(String(imperator)).toContain("Imperator dispatched");
    spawns = host.harness.inspection.sdk.callsTo("threads.spawn");
    const imperatorSpawn = spawns[spawns.length - 1]![0] as Record<string, unknown>;
    prompt = imperatorSpawn.prompt as string;
    expect(prompt).toContain("You are an Imperator");
    expect(prompt).toContain("Do not create issues. Do not create pull requests.");
    expect(prompt).toContain("Report ONLY to the Mayor");

    // Patrol threads are role-gated like polecats: report tool only.
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; role: string }[];
    };
    const imperatorThread = status.threads.find((thread) => thread.role === "imperator")!;
    const configuration = await host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ thread: { id: imperatorThread.threadId } }),
    );
    expect(configuration.tools.map((tool: { name: string }) => tool.name)).toEqual(["polecat_report"]);
    expect(configuration.instructions).toContain("Imperator");

    // A second dispatch while the first is active skips instead of piling up.
    const again = await host.harness.behavior.callAgentTool(
      "town_imperator",
      { rigProjectId: "proj_rig" },
      { threadId: mayorId },
    );
    expect(String(again)).toContain("already patrolling");
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(spawns.length);
  });

  it("scheduled patrol sweeps dispatch one patrol per rig", async () => {
    const host = createFakePluginHost({
      pluginId: "madmax",
      agentSkillIds: ["mayor", "polecat"],
      settings: { imperatorCron: "0 3 * * *" },
    });
    hosts.push(host);
    await plugin(host.bb);
    const dir = await mkdtemp(join(tmpdir(), "madmax-patrol-"));
    await execFileAsync("bd", ["init"], { cwd: dir, timeout: 120_000 });
    host.harness.inspection.sdk.stub("threadSections.list", () => []);
    host.harness.inspection.sdk.stub("threadSections.create", () => ({ id: "sec_town", name: "Town" }));
    host.harness.inspection.sdk.stub("projects.get", (args: { projectId: string }) => ({
      id: args.projectId,
      name: args.projectId === "proj_rig" ? "authify" : "MyTown",
      kind: "standard",
      gitRemoteUrl: null,
      createdAt: 0,
      updatedAt: 0,
      sources: [
        {
          id: "src_1", projectId: args.projectId, hostId: "host_1",
          isDefault: true, path: dir, type: "local_path", createdAt: 0, updatedAt: 0,
        },
      ],
    }));
    host.harness.inspection.sdk.stub("hosts.list", () => [{ id: "host_1", status: "connected" }]);
    let counter = 0;
    host.harness.inspection.sdk.stub("threads.spawn", () =>
      makeThreadResponse({ id: `thr_patrol_${counter++}`, status: "starting" }));
    host.harness.inspection.sdk.stub("threads.send", () => ({ ok: true }));
    host.harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
    await host.harness.behavior.setSettings({ townProject: "proj_town" });
    await host.harness.behavior.callRpc("start", { projectId: "proj_town" });
    await host.harness.behavior.callRpc("rigAdd", { projectId: "proj_rig" });

    await host.harness.behavior.runSchedule("imperator-patrol");

    const spawns = host.harness.inspection.sdk.callsTo("threads.spawn");
    const patrolSpawns = spawns.map((args) => args[0] as Record<string, unknown>);
    expect(
      patrolSpawns.some((spawn) => (spawn.prompt as string).includes("You are an Imperator")),
    ).toBe(true);
  });

  it("town_adopt_pr mints a maintenance bead and spawns a maintainer", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    const { origin } = await makeWorktree();
    const rigName = origin.split("/").pop()!;
    host.harness.inspection.sdk.stub("projects.get", (args: { projectId: string }) => ({
      id: args.projectId,
      name: args.projectId === "proj_cloned_rig" ? rigName : "MyTown",
      kind: "standard",
      gitRemoteUrl: null,
      createdAt: 0,
      updatedAt: 0,
      sources: [
        {
          id: "src_1", projectId: args.projectId, hostId: "host_1",
          isDefault: true, path: dir, type: "local_path", createdAt: 0, updatedAt: 0,
        },
      ],
    }));
    host.harness.inspection.sdk.stub("projects.create", (args: { name: string }) => ({
      id: "proj_cloned_rig",
      name: args.name,
      kind: "standard",
      sources: [],
    }));

    const result = await host.harness.behavior.callAgentTool(
      "town_adopt_pr",
      { gitUrl: origin, prNumber: 7 },
      { threadId: mayorId },
    );
    expect(String(result)).toContain(`Adopted PR ${rigName}#7`);

    // A dedicated maintenance bead exists, tagged with the rig.
    const issues = await bdList(dir);
    const bead = issues.find((issue) => issue.title === `Maintain PR #7 of ${rigName}`)!;
    expect(bead.labels).toContain(rigName);

    // The maintainer spawned in the rig, linked to the bead, with the
    // maintenance brief: checkout authorized, posting forbidden, clean text.
    const spawns = host.harness.inspection.sdk.callsTo("threads.spawn");
    const spawn = spawns[spawns.length - 1]![0] as Record<string, unknown>;
    expect(spawn.projectId).toBe("proj_cloned_rig");
    expect((spawn.pluginMetadata as Record<string, unknown>).beadId).toBe(bead.id);
    expect(spawn.environment).toMatchObject({
      type: "host",
      workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
    });
    const prompt = spawn.prompt as string;
    expect(prompt).toContain("git fetch origin refs/pull/7/head");
    expect(prompt).toContain("Push commits to the pull request branch");
    expect(prompt).toContain("Do not post comments, reviews, or approvals. Do not merge.");
    expect(prompt).toContain("No internal vocabulary");
  });

  it("ledgerInit initializes a bare town checkout", async () => {
    const host = createFakePluginHost({ pluginId: "madmax", agentSkillIds: ["mayor", "polecat"] });
    hosts.push(host);
    await plugin(host.bb);
    const dir = await mkdtemp(join(tmpdir(), "madmax-bare-"));
    host.harness.inspection.sdk.stub("projects.get", (args: { projectId: string }) => ({
      id: args.projectId,
      name: "MyTown",
      kind: "standard",
      gitRemoteUrl: null,
      createdAt: 0,
      updatedAt: 0,
      sources: [
        {
          id: "src_1", projectId: args.projectId, hostId: "host_1",
          isDefault: true, path: dir, type: "local_path", createdAt: 0, updatedAt: 0,
        },
      ],
    }));
    await host.harness.behavior.setSettings({ townProject: "proj_town" });

    const before = (await host.harness.behavior.callRpc("status", null)) as {
      ledger: { initialized: boolean } | null;
    };
    expect(before.ledger?.initialized).toBe(false);

    const result = (await host.harness.behavior.callRpc("ledgerInit", {})) as {
      initialized: boolean;
      path: string;
    };
    expect(result.initialized).toBe(true);
    expect(result.path).toBe(dir);
    expect(existsSync(join(dir, ".beads"))).toBe(true);

    const after = (await host.harness.behavior.callRpc("status", null)) as {
      ledger: { initialized: boolean; path: string | null } | null;
    };
    expect(after.ledger?.initialized).toBe(true);
    expect(after.ledger?.path).toBe(dir);
  });
  it("a direct sling auto-files a bead in the ledger", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    await host.harness.behavior.callAgentTool(
      "town_sling",
      { title: "Fix the flux capacitor", mission: "It does not charge under alternating current.", successCriteria: ["charges to 1.21 jigawatts"] },
      { threadId: mayorId },
    );
    const beads = await bdList(dir);
    const bead = beads.find((issue) => issue.title === "Fix the flux capacitor");
    expect(bead, "auto-created bead exists in the ledger").toBeDefined();
    expect(bead!.status).toBe("in_progress");
    expect(bead!.description).toContain("jigawatts");

    const status = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; role: string; beadId: string | null }[];
    };
    const polecat = status.threads.find((thread) => thread.role === "polecat")!;
    expect(polecat.beadId).toBe(bead!.id);
  });

  it("a polecat requests its own review; findings route back to the polecat; re-review works after reporting", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    const polecatId = await slingFirstBead(host, dir, mayorId);

    const requested = await host.harness.behavior.callAgentTool(
      "polecat_request_review",
      { mode: "lite", focus: "correctness" },
      { threadId: polecatId },
    );
    expect(String(requested)).toContain("Review requested");

    const spawns = host.harness.inspection.sdk.callsTo("threads.spawn");
    const reviewerSpawn = spawns[spawns.length - 1]![0] as Record<string, unknown>;
    expect(reviewerSpawn.environment).toEqual({ type: "reuse", environmentId: "env_work_1" });
    expect(reviewerSpawn.parentThreadId).toBe(polecatId);
    expect(reviewerSpawn.pluginMetadata).toMatchObject({ role: "reviewer" });

    // A second request while the reviewer is pending is a no-op.
    const again = await host.harness.behavior.callAgentTool(
      "polecat_request_review",
      {},
      { threadId: polecatId },
    );
    expect(String(again)).toContain("already in progress");
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(spawns.length);

    // The reviewer reports; the findings must land in the POLECAT thread, not the Mayor's.
    // Find the reviewer thread id via the town roster.
    const roster = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; role: string }[];
    };
    const reviewer = roster.threads.find((thread) => thread.role === "reviewer")!;
    expect(reviewer).toBeDefined();

    await host.harness.behavior.callAgentTool(
      "polecat_report",
      { state: "ready", result: "Fixed. Verdict: ship." },
      { threadId: reviewer.threadId },
    );
    const sends = host.harness.inspection.sdk.callsTo("threads.send") as [unknown][];
    const reviewNotices = sends
      .map((args) => args[0] as { threadId?: string; input?: { text?: string }[] })
      .filter((payload) => JSON.stringify(payload).includes("Reviewer report"));
    expect(reviewNotices.length).toBeGreaterThan(0);
    for (const notice of reviewNotices) expect(notice.threadId).toBe(polecatId);

    // After the reviewer reported, a fresh review request spawns a NEW reviewer.
    const respawn = await host.harness.behavior.callAgentTool(
      "polecat_request_review",
      {},
      { threadId: polecatId },
    );
    expect(String(respawn)).toContain("Review requested");
    expect(host.harness.inspection.sdk.callsTo("threads.spawn").length).toBeGreaterThan(spawns.length);
  });

  it("town_review reuses a fresh verdict instead of spawning a duplicate reviewer", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    const polecatId = await slingFirstBead(host, dir, mayorId);
    const reviewers = () =>
      host.harness.inspection.sdk
        .callsTo("threads.spawn")
        .filter((call) => (call[0] as { pluginMetadata?: { role?: string } }).pluginMetadata?.role === "reviewer");

    // The polecat reviews its own work first.
    await host.harness.behavior.callAgentTool(
      "polecat_request_review",
      { mode: "lite" },
      { threadId: polecatId },
    );
    const reviewerId = (await rosterIdsOf(host)).find((t) => t.role === "reviewer")!.threadId;
    await host.harness.behavior.callAgentTool(
      "polecat_report",
      { state: "ready", result: "Findings: none blocking. Verdict: ship." },
      { threadId: reviewerId },
    );
    expect(reviewers()).toHaveLength(1);

    // The Mayor asks for a review of the same work — it must reuse, not respawn.
    const reused = await host.harness.behavior.callAgentTool(
      "town_review",
      { threadId: polecatId },
      { threadId: mayorId },
    );
    expect(String(reused)).toContain("already exists");
    expect(reviewers()).toHaveLength(1);

    // Force spawns a fresh reviewer even with a fresh verdict on hand.
    await host.harness.behavior.callAgentTool(
      "town_review",
      { threadId: polecatId, force: true },
      { threadId: mayorId },
    );
    expect(reviewers()).toHaveLength(2);

    // The worker files a new report — the old verdict no longer covers the work.
    const freshReviewer = (await rosterIdsOf(host)).filter((t) => t.role === "reviewer")[1]!;
    await host.harness.behavior.callAgentTool(
      "polecat_report",
      { state: "ready", result: "Found and fixed one HIGH issue. Verdict: ship." },
      { threadId: freshReviewer.threadId },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    await host.harness.behavior.callAgentTool(
      "polecat_report",
      { state: "ready", result: "Fixes verified locally." },
      { threadId: polecatId },
    );
    const afterReport = await host.harness.behavior.callAgentTool(
      "town_review",
      { threadId: polecatId },
      { threadId: mayorId },
    );
    expect(String(afterReport)).not.toContain("already exists");
    expect(reviewers().length).toBeGreaterThanOrEqual(3);
  });

  async function rosterIdsOf(host: Host["host"]) {
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; role: string }[];
    };
    return status.threads;
  }

  it("town_review findings route to the Mayor, not the polecat", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    const polecatId = await slingFirstBead(host, dir, mayorId);

    await host.harness.behavior.callAgentTool(
      "town_review",
      { threadId: polecatId },
      { threadId: mayorId },
    );
    const roster = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; role: string }[];
    };
    const reviewer = roster.threads.find((thread) => thread.role === "reviewer")!;
    await host.harness.behavior.callAgentTool(
      "polecat_report",
      { state: "ready", result: "One HIGH finding: missing auth check." },
      { threadId: reviewer.threadId },
    );
    const sends = host.harness.inspection.sdk.callsTo("threads.send") as [unknown][];
    const reviewNotices = sends
      .map((args) => args[0] as { threadId?: string })
      .filter((payload) => JSON.stringify(payload).includes("Reviewer report"));
    expect(reviewNotices.length).toBeGreaterThan(0);
    for (const notice of reviewNotices) expect(notice.threadId).toBe(mayorId);
  });

  it("reuses a live Mayor the DB has marked failed instead of spawning another", async () => {
    const { host, mayorId } = await makeLedgerHost();
    // A transport error can mark a live thread failed in the DB even though it
    // is still running. The start flow must reconcile the latest Mayor against
    // its live status and reuse it rather than spawn a duplicate.
    host.bb.storage.database().prepare("UPDATE town_threads SET state='failed' WHERE thread_id=?").run(mayorId);
    host.harness.inspection.sdk.stub("threads.get", (args: { threadId: string }) =>
      makeThreadResponse({
        id: args.threadId,
        status: "active",
        sectionId: "sec_town",
        visibility: "visible",
        title: "Mayor · MyTown",
        deletedAt: null,
        archivedAt: null,
      }));
    const again = (await host.harness.behavior.callRpc("start", { projectId: "proj_town" })) as {
      threadId: string;
      created: boolean;
    };
    expect(again.created).toBe(false);
    expect(again.threadId).toBe(mayorId);
    // No second Mayor thread was spawned.
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
  });

  it("caps concurrent live tasks and refuses a sling at the limit", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    await host.harness.behavior.setSettings({ maxLiveTasks: "1" });
    // The first sling starts a worker and is allowed.
    await host.harness.behavior.callAgentTool(
      "town_sling",
      { title: "First job", mission: "Do the first thing." },
      { threadId: mayorId },
    );
    // A second sling is refused while the first is still live — at the cap.
    await expect(
      host.harness.behavior.callAgentTool(
        "town_sling",
        { title: "Second job", mission: "Do the second thing." },
        { threadId: mayorId },
      ),
    ).rejects.toThrow(/cap/i);
    // Only the Mayor + one worker were ever spawned — no stranded work.
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(2);
    expect(await bdList(dir)).toHaveLength(1);
  });

  it("releases a cap slot when a live task finishes", async () => {
    const { host, dir, mayorId } = await makeLedgerHost();
    await host.harness.behavior.setSettings({ maxLiveTasks: "1" });
    const polecatId = await slingFirstBead(host, dir, mayorId);
    // Completing the worker frees its slot.
    await host.harness.behavior.callAgentTool(
      "town_complete",
      { threadId: polecatId, result: "Done and verified." },
      { threadId: mayorId },
    );
    // A new sling is allowed again once the slot is free.
    await host.harness.behavior.callAgentTool(
      "town_sling",
      { title: "Next job", mission: "Do the next thing." },
      { threadId: mayorId },
    );
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(3);
  });

  it("reports live task counts and the cap in status", async () => {
    const { host, mayorId } = await makeLedgerHost();
    await host.harness.behavior.setSettings({ maxLiveTasks: "3" });
    await host.harness.behavior.callAgentTool(
      "town_sling",
      { title: "A job", mission: "Do it." },
      { threadId: mayorId },
    );
    const status = (await host.harness.behavior.callRpc("status", null)) as {
      liveTasks: number;
      maxLiveTasks: number;
    };
    expect(status.maxLiveTasks).toBe(3);
    expect(status.liveTasks).toBe(1); // just the one worker — the Mayor is excluded
  });

  it("stands down a freshly-spawned Mayor when another Mayor is still alive", async () => {
    const { host, mayorId } = await makeLedgerHost();
    // mayorId (A) is the town's original, still-live Mayor. Insert a *newer*
    // Mayor row that the live API reports as deleted, so ensureMayor can't
    // reuse it and falls through to spawnMayor — whose backstop must then find
    // the alive A and stand the freshly-spawned duplicate down.
    const when = Date.now() + 1000;
    host.bb.storage.database()
      .prepare(
        "INSERT INTO town_threads (thread_id, role, project_id, mayor_thread_id, worker_thread_id, bead_id, tier, title, state, status, active_since, active_cycle, stall_alerted_cycle, created_at, updated_at) " +
          "VALUES (?, 'mayor', 'proj_town', NULL, NULL, NULL, NULL, 'Mayor · MyTown', 'starting', 'starting', NULL, 0, NULL, ?, ?)",
      )
      .run("thr_stale_mayor", when, when);
    // Branch threads.get on threadId: the stale newest Mayor reads deleted,
    // the original A stays alive.
    host.harness.inspection.sdk.stub("threads.get", (args: { threadId: string }) =>
      makeThreadResponse({
        id: args.threadId,
        status: "idle",
        environmentId: "env_work_1",
        ...(args.threadId === mayorId
          ? { deletedAt: null, archivedAt: null }
          : { deletedAt: "2026-01-01T00:00:00Z", archivedAt: null }),
      }));
    const spawnsBefore = host.harness.inspection.sdk.callsTo("threads.spawn").length;
    const rerun = (await host.harness.behavior.callRpc("start", { projectId: "proj_town" })) as {
      threadId: string;
      created: boolean;
    };
    // The backstop fired: a duplicate WAS spawned, but the result keeps the
    // alive original and reports it as reused (not created).
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(spawnsBefore + 1);
    expect(rerun.created).toBe(false);
    expect(rerun.threadId).toBe(mayorId);
  });

  it("archives the duplicate thread when the backstop stands it down", async () => {
    const { host, mayorId } = await makeLedgerHost();
    // The original Mayor (mayorId) is still live. A newer, terminal Mayor row
    // forces ensureMayor to spawn a duplicate instead of reusing the original —
    // and the backstop must then stand the duplicate down by ARCHIVING its
    // thread, not merely marking its DB row complete. A later thread.idle would
    // otherwise flip that complete back to idle and revive a second Mayor.
    const when = Date.now() + 1000;
    host.bb.storage.database()
      .prepare(
        "INSERT INTO town_threads (thread_id, role, project_id, mayor_thread_id, worker_thread_id, bead_id, tier, title, state, status, active_since, active_cycle, stall_alerted_cycle, created_at, updated_at) " +
          "VALUES (?, 'mayor', 'proj_town', NULL, NULL, NULL, NULL, 'Mayor · MyTown', 'starting', 'starting', NULL, 0, NULL, ?, ?)",
      )
      .run("thr_stale_mayor", when, when);
    // The original Mayor stays alive; the stale newest reads deleted, so the
    // start flow spawns a duplicate rather than reusing the original.
    host.harness.inspection.sdk.stub("threads.get", (args: { threadId: string }) =>
      makeThreadResponse({
        id: args.threadId,
        status: "idle",
        environmentId: "env_work_1",
        ...(args.threadId === mayorId
          ? { deletedAt: null, archivedAt: null }
          : { deletedAt: "2026-01-01T00:00:00Z", archivedAt: null }),
      }));
    // Capture the id the duplicate spawn returns so we can assert the archive
    // targeted exactly that thread.
    let spawnedDup: string | undefined;
    host.harness.inspection.sdk.stub("threads.spawn", () => {
      const thread = makeThreadResponse({ id: "thr_duplicate", status: "starting" });
      spawnedDup = thread.id;
      return thread;
    });
    const rerun = (await host.harness.behavior.callRpc("start", { projectId: "proj_town" })) as {
      threadId: string;
      created: boolean;
    };
    // The backstop fired: a duplicate was spawned and stood down — the survivor
    // is returned, not the duplicate.
    expect(rerun.created).toBe(false);
    expect(rerun.threadId).toBe(mayorId);
    expect(spawnedDup).toBeDefined();
    // The duplicate's thread was archived — not just DB-marked complete — so a
    // later thread.idle can't revive it as a second Mayor.
    const archives = host.harness.inspection.sdk.callsTo("threads.archive") as [{ threadId: string }][];
    expect(archives.some((call) => call[0].threadId === spawnedDup)).toBe(true);
    expect(archives.some((call) => call[0].threadId === mayorId)).toBe(false);
    // The stand-down is silent for the survivor: no user-visible message —
    // it fired on every config-write reload and the survivor needs no action
    // — but the town feed keeps the record.
    const sends = host.harness.inspection.sdk.callsTo("threads.send") as [{ threadId: string; input?: unknown }][];
    expect(sends.some((call) => call[0].threadId === mayorId)).toBe(false);
    const events = host.bb.storage.database()
      .prepare("SELECT kind, message FROM town_events WHERE message LIKE '%stood down%'")
      .all() as { kind: string; message: string }[];
    expect(events.some((event) => event.kind === "mayor")).toBe(true);
  });

});

describe("forge detection", () => {
  const hosts: Host["host"][] = [];

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose();
  });

  async function makeForgeHost() {
    const host = createFakePluginHost({ pluginId: "madmax", agentSkillIds: ["mayor", "polecat"] });
    hosts.push(host);
    await plugin(host.bb);
    host.harness.inspection.sdk.stub("threadSections.list", () => []);
    host.harness.inspection.sdk.stub("threadSections.create", () => ({ id: "sec_town", name: "Town" }));
    host.harness.inspection.sdk.stub("projects.get", (args: { projectId: string }) => ({
      id: args.projectId,
      name: args.projectId === "proj_rig" ? "Rig One" : "MyTown",
    }));
    host.harness.inspection.sdk.stub("hosts.list", () => [{ id: "host_1", status: "connected" }]);
    let counter = 0;
    host.harness.inspection.sdk.stub("threads.spawn", () => {
      const thread = makeThreadResponse({ id: `thr_forge_${counter++}`, status: "starting" });
      return thread;
    });
    host.harness.inspection.sdk.stub("threads.send", () => ({ ok: true }));
    host.harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
    const started = (await host.harness.behavior.callRpc("start", { projectId: "proj_town" })) as {
      threadId: string;
      created: boolean;
    };
    return { host, started };
  }

  it("distinguishes the real gitea-cli (gt) from other gt binaries", () => {
    expect(looksLikeGiteaCli("gt version 1.2.0\nhttps://gitea.com/gitea/cli/releases/tag/v1.2.0\nbuilt with go1.27.3")).toBe(true);
    expect(looksLikeGiteaCli("gt version 1.4.27 (Graphite)\nhttps://graphite.dev")).toBe(false);
    expect(looksLikeGiteaCli("gt version 0.9.0")).toBe(false);
  });

  it("detectGiteaCli prefers verified gt, falls back to tea, else null", async () => {
    // gt is gitea-cli
    expect(await detectGiteaCli(async (bin) => (bin === "gt" ? "gt version 1.2.0\nhttps://gitea.com/gitea/cli" : (() => { throw new Error("no tea"); })()))).toBe("gt");
    // gt is some other tool, tea exists -> tea
    expect(await detectGiteaCli(async (bin) => {
      if (bin === "gt") return "gt version 1.4.27 (Graphite)";
      if (bin === "tea") return "tea 0.9.2";
      throw new Error("missing");
    })).toBe("tea");
    // gt is some other tool, no tea -> null (never silently treat it as Gitea's)
    expect(await detectGiteaCli(async (bin) => {
      if (bin === "gt") return "gt version 1.4.27 (Graphite)";
      throw new Error("missing");
    })).toBeNull();
    // nothing installed -> null
    expect(await detectGiteaCli(async () => { throw new Error("missing"); })).toBeNull();
  });

  it("maps remote URLs to forges by host, never by path", () => {
    expect(forgeFromRemote("https://github.com/acme/repo.git")).toBe("github");
    expect(forgeFromRemote("git@github.com:acme/repo.git")).toBe("github");
    expect(forgeFromRemote("ssh://git@github.acme-corp.example:2222/acme/repo.git")).toBe("github");
    expect(forgeFromRemote("https://gitlab.com/acme/repo.git")).toBe("gitlab");
    expect(forgeFromRemote("git@gitlab.internal.example:acme/repo.git")).toBe("gitlab");
    expect(forgeFromRemote("https://codeberg.org/acme/repo.git")).toBe("gitea");
    expect(forgeFromRemote("https://forgejo.example.com/acme/repo.git")).toBe("gitea");
    expect(forgeFromRemote("https://git.example.com/acme/repo.git")).toBeNull();
    expect(forgeFromRemote("https://example.com/github-mirror/repo.git")).toBeNull();
    expect(forgeFromRemote("/local/path/repo")).toBeNull();
    expect(forgeFromRemote(null)).toBeNull();
  });

  it("extracts PR/MR URLs from report text", () => {
    const found = parsePrUrls(
      "Opened https://github.com/acme/repo/pull/123 and review https://gitlab.example.com/grp/proj/-/merge_requests/9 please; no link here: not-a-pr",
    );
    expect(found).toEqual([
      { url: "https://github.com/acme/repo/pull/123", number: 123, forge: "github" },
      { url: "https://gitlab.example.com/grp/proj/-/merge_requests/9", number: 9, forge: "gitlab" },
    ]);
    expect(parsePrUrls("see https://codeberg.org/acme/repo/pulls/77")[0]?.forge).toBe("gitea");
    expect(parsePrUrls("nothing pr-like")).toEqual([]);
  });

  it("parses forge CLI state output conservatively", () => {
    expect(parseForgePrState("MERGED\n")).toBe("merged");
    expect(parseForgePrState('{"state":"merged"}')).toBe("merged");
    expect(parseForgePrState('{"state":"opened"}')).toBe("open");
    expect(parseForgePrState('{"state":"canceled"}')).toBe("closed");
    expect(parseForgePrState("State: closed")).toBe("closed");
    expect(parseForgePrState("totally unrecognized output")).toBeNull();
  });

  it("pins and clears a rig forge via town_set_rig_forge, shaping sling briefs", async () => {
    const { host, started } = await makeForgeHost();
    await host.harness.behavior.callRpc("rigAdd", { projectId: "proj_rig" });

    // Pin to tea: sling brief should carry the tea guidance.
    const pinned = await host.harness.behavior.callAgentTool(
      "town_set_rig_forge",
      { projectId: "proj_rig", forge: "tea" },
      { threadId: started.threadId },
    );
    expect(String(pinned)).toContain('set to tea');
    await host.harness.behavior.callAgentTool(
      "town_sling",
      { title: "Pin check", mission: "Check the pin.", openPr: true, rigProjectId: "proj_rig" },
      { threadId: started.threadId },
    );
    const spawns = host.harness.inspection.sdk.callsTo("threads.spawn");
    const pinnedPrompt = String((spawns[spawns.length - 1]![0] as { prompt: string }).prompt);
    expect(pinnedPrompt).toContain("tea");

    // "none" pin: forge commands are forbidden in the brief.
    await host.harness.behavior.callAgentTool(
      "town_set_rig_forge",
      { projectId: "proj_rig", forge: "none" },
      { threadId: started.threadId },
    );
    await host.harness.behavior.callAgentTool(
      "town_sling",
      { title: "Pin check 2", mission: "Check opt-out.", openPr: true, rigProjectId: "proj_rig" },
      { threadId: started.threadId },
    );
    const spawns2 = host.harness.inspection.sdk.callsTo("threads.spawn");
    const nonePrompt = String((spawns2[spawns2.length - 1]![0] as { prompt: string }).prompt);
    expect(nonePrompt).toContain("No forge CLI (gh/glab/gt/tea) is available");
    expect(nonePrompt).not.toContain("gh pr create");

    // "auto" clears the pin; unknown remote → degraded (no CLI detected) but no error.
    const cleared = await host.harness.behavior.callAgentTool(
      "town_set_rig_forge",
      { projectId: "proj_rig", forge: "auto" },
      { threadId: started.threadId },
    );
    expect(String(cleared)).toContain("set to auto");

    // Alias: gitea normalizes to gt (the maintained Gitea CLI).
    const aliased = await host.harness.behavior.callAgentTool(
      "town_set_rig_forge",
      { projectId: "proj_rig", forge: "gitea" },
      { threadId: started.threadId },
    );
    expect(String(aliased)).toContain("set to gt");

    // Rejects an unknown forge.
    await expect(
      host.harness.behavior.callAgentTool(
        "town_set_rig_forge",
        { projectId: "proj_rig", forge: "bitbucket" },
        { threadId: started.threadId },
      ),
    ).rejects.toThrow(/Unknown forge/);
  });
});

describe("worker controls (townNudge / townInterrupt / townEnd)", () => {
  const hosts: Host["host"][] = [];

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose();
  });

  /** A town with one slung polecat; returns the mayor and polecat thread ids. */
  async function makeWorkerHost(options: { status?: string } = {}) {
    const host = createFakePluginHost({ pluginId: "madmax", agentSkillIds: ["mayor", "polecat"] });
    hosts.push(host);
    await plugin(host.bb);
    host.harness.inspection.sdk.stub("threadSections.list", () => []);
    host.harness.inspection.sdk.stub("threadSections.create", () => ({ id: "sec_town", name: "Town" }));
    host.harness.inspection.sdk.stub("hosts.list", () => [{ id: "host_1", status: "connected" }]);
    host.harness.inspection.sdk.stub("threads.send", () => ({ ok: true }));
    host.harness.inspection.sdk.stub("threads.stop", () => ({ ok: true }));
    host.harness.inspection.sdk.stub("threads.archive", () => ({ ok: true }));
    host.harness.inspection.sdk.stub("threads.get", () => ({ status: options.status ?? "active", deletedAt: null, archivedAt: null }));
    let counter = 0;
    const spawned: string[] = [];
    host.harness.inspection.sdk.stub("threads.spawn", () => {
      const thread = makeThreadResponse({ id: `thr_worker_${counter++}`, status: "starting" });
      spawned.push(thread.id);
      return thread;
    });
    const started = await host.harness.behavior.callRpc("start", { projectId: "proj_town" });
    await host.harness.behavior.callAgentTool(
      "town_sling",
      { title: "Fix the cart", mission: "Fix the cart total bug." },
      { threadId: started.threadId },
    );
    return { host, mayorId: started.threadId, polecatId: spawned[1]! };
  }

  it("townNudge queues behind the turn, or steers it when asked", async () => {
    const { host, mayorId, polecatId } = await makeWorkerHost();
    await host.harness.behavior.callRpc("townNudge", { threadId: polecatId, text: "Slow down." });
    const queued = host.harness.inspection.sdk.callsTo("threads.send");
    const toPolecat = queued.filter((call) => (call[0] as { threadId: string }).threadId === polecatId);
    expect(toPolecat).toHaveLength(1);
    expect(toPolecat[0]![0] as { mode: string }).toMatchObject({ mode: "queue-if-active" });

    await host.harness.behavior.callRpc("townNudge", { threadId: polecatId, text: "Steer now.", steer: true });
    const steered = host.harness.inspection.sdk.callsTo("threads.send").filter(
      (call) => (call[0] as { threadId: string }).threadId === polecatId,
    );
    expect(steered).toHaveLength(2);
    expect(steered[1]![0] as { mode: string }).toMatchObject({ mode: "steer-if-active" });
    expect(steered[1]![0] as { input: { type: string; text: string }[] }).toMatchObject({
      input: [{ type: "text", text: "Steer now." }],
    });
    await expect(
      host.harness.behavior.callRpc("townNudge", { threadId: mayorId, text: "no" }),
    ).rejects.toThrow(/No managed polecat/);
  });

  it("townInterrupt stops the running turn", async () => {
    const { host, polecatId } = await makeWorkerHost();
    const result = await host.harness.behavior.callRpc("townInterrupt", { threadId: polecatId });
    expect(result).toMatchObject({ threadId: polecatId });
    const stops = host.harness.inspection.sdk.callsTo("threads.stop");
    expect(stops.some((call) => (call[0] as { threadId: string }).threadId === polecatId)).toBe(true);
  });

  it("townInterrupt leaves an idle turn alone — no stop is issued", async () => {
    const { host, polecatId } = await makeWorkerHost({ status: "idle" });
    const result = await host.harness.behavior.callRpc("townInterrupt", { threadId: polecatId });
    expect(result).toMatchObject({ threadId: polecatId, stopped: false });
    expect(host.harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(0);
  });

  it("townEnd asks to confirm when the worker still has open work, then ends it", async () => {
    const { host, polecatId } = await makeWorkerHost();
    const first = await host.harness.behavior.callRpc("townEnd", { threadId: polecatId });
    expect(first).toMatchObject({ ended: false, needsConfirmation: true });
    expect(host.harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(0);

    const second = await host.harness.behavior.callRpc("townEnd", { threadId: polecatId, confirmed: true });
    expect(second).toMatchObject({ ended: true, needsConfirmation: false });
    const archives = host.harness.inspection.sdk.callsTo("threads.archive");
    expect(archives.some((call) => (call[0] as { threadId: string }).threadId === polecatId)).toBe(true);

    const status = (await host.harness.behavior.callRpc("status", null)) as {
      threads: { threadId: string; state: string }[];
    };
    expect(status.threads.find((thread) => thread.threadId === polecatId)?.state).toBe("archived");
  });

  it("townRelaunch refuses a worker that is still running", async () => {
    const { host, polecatId } = await makeWorkerHost();
    await expect(
      host.harness.behavior.callRpc("townRelaunch", { threadId: polecatId }),
    ).rejects.toThrow(/only once it has ended/);
  });

  it("townNote delivers a note about the worker to the Mayor", async () => {
    const { host, mayorId, polecatId } = await makeWorkerHost();
    const result = await host.harness.behavior.callRpc("townNote", { threadId: polecatId, text: "Watch the totals." });
    expect(result).toMatchObject({ threadId: polecatId });
    const sends = host.harness.inspection.sdk.callsTo("threads.send");
    const toMayor = sends.find((call) => (call[0] as { threadId: string }).threadId === mayorId);
    expect(toMayor).toBeDefined();
    expect(toMayor![0] as { mode: string }).toMatchObject({ mode: "queue-if-active" });
    expect(toMayor![0] as { input: { type: string; text: string }[] }).toMatchObject({
      input: [{ type: "text", text: expect.stringContaining("Watch the totals.") }],
    });
  });
});

describe("polecat_report schema", () => {
  it("exports a top-level object JSON schema for provider tool validation", () => {
    // Pin the artifact providers see: the SDK serializes tool input schemas.
    const schema = z.toJSONSchema(reportParams, { io: "input" }) as Record<string, unknown>;
    expect(schema.type).toBe("object");
    expect(schema.anyOf).toBeUndefined();
    expect(schema.oneOf).toBeUndefined();
    expect(schema.allOf).toBeUndefined();
  });

  it("keeps the schema flat while carrying image and attachment fields", () => {
    const schema = z.toJSONSchema(reportParams, { io: "input" }) as {
      type: string;
      anyOf?: unknown;
      oneOf?: unknown;
      allOf?: unknown;
      properties: Record<string, { type?: string; items?: { type?: string }; maxItems?: number }>;
    };
    expect(schema.type).toBe("object");
    expect(schema.anyOf).toBeUndefined();
    expect(schema.oneOf).toBeUndefined();
    expect(schema.allOf).toBeUndefined();
    for (const field of ["images", "attachments"] as const) {
      expect(schema.properties[field]?.type).toBe("array");
      expect(schema.properties[field]?.items?.type).toBe("string");
      expect(schema.properties[field]?.maxItems).toBe(10);
    }
  });

  it("accepts image and attachment arrays in every runtime state", () => {
    const extras = { images: ["/abs/after.png"], attachments: ["/abs/run.log"] };
    const ready = reportRules.parse({ state: "ready", result: "Done.", ...extras });
    expect(ready.images).toEqual(["/abs/after.png"]);
    expect(ready.attachments).toEqual(["/abs/run.log"]);
    expect(reportRules.parse({ state: "active", ...extras }).state).toBe("active");
    expect(reportRules.parse({ state: "idle", ...extras }).state).toBe("idle");
    expect(reportRules.parse({ state: "failed", result: "Lint broke", ...extras }).state).toBe("failed");
    expect(
      reportRules.parse({ state: "blocked", blocker: "Needs creds", recommendation: "Log in", ...extras }).state,
    ).toBe("blocked");
    expect(() => reportRules.parse({ state: "ready", result: "Done.", images: "after.png" })).toThrow();
    expect(() => reportRules.parse({ state: "ready", result: "Done.", attachments: 42 })).toThrow();
    expect(() =>
      reportRules.parse({ state: "ready", result: "Done.", images: Array.from({ length: 11 }, (_, i) => `/abs/${i}.png`) }),
    ).toThrow();
    expect(() => reportRules.parse({ state: "ready", result: "Done.", attachments: [""] })).toThrow();
  });

  it("enforces ready and blocked rules at runtime", () => {
    expect(() => reportRules.parse({ state: "ready" })).toThrow();
    expect(() => reportRules.parse({ state: "blocked", blocker: "x" })).toThrow();
    expect(() => reportRules.parse({ state: "blocked", recommendation: "x" })).toThrow();
    expect(reportRules.parse({ state: "ready", result: "Done." }).state).toBe("ready");
    expect(() => reportRules.parse({ state: "ready", result: "   " })).toThrow();
    expect(() => reportRules.parse({ state: "active", blocker: "x" })).toThrow();
    expect(() => reportRules.parse({ state: "blocked", blocker: "  ", recommendation: "x" })).toThrow();
    expect(() => reportRules.parse({ state: "blocked", blocker: "x", recommendation: "  " })).toThrow();
    expect(reportRules.parse({ state: "idle" }).state).toBe("idle");
    expect(() => reportRules.parse({ state: "idle", blocker: "x" })).toThrow();
    expect(() => reportRules.parse({ state: "failed", blocker: "x" })).toThrow();
    expect(reportRules.parse({ state: "failed", result: "Lint broke" }).state).toBe("failed");
    expect(() => parseReport({ state: "ready" })).toThrow(/Invalid polecat_report: result: /);
    expect(
      reportRules.parse({ state: "blocked", blocker: "Needs creds", recommendation: "Log in" }).state,
    ).toBe("blocked");
  });
});

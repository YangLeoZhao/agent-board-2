// A stand-in for the platform in Node (T313): one database file and the one Durable Object on it, built from a
// build of the Worker, wired to fakes and a virtual clock. The object's `ctx` is the platform's, history and all:
// a bookmark is a copy of the file. A bookmark taken for the next start is put back when the object starts again,
// at the next request after it aborted or a build was deployed; the bookmark that undoes it is the file just before.
// Switches: `down`, the history cannot be reached; `refuseBookmarks`, the platform takes no bookmark to go back to;
// `forgetRestores`, it takes the bookmark and does not go back. `auth`, the owner's, may be set, as a deploy sets it.
// `secret` proves the points to go back to (server/recovery.ts), each platform's its own; `naming`, if set, is called
// while the platform names a moment, before it answers its bookmark.
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Ts } from "../../core/types.ts";
import { factoryObject, type DurableState, type Factory } from "../do.ts";
import type { ObjectBucket } from "../export.ts";
import { Refused } from "../fresh.ts";
import { json } from "../http.ts";
import { LATEST_MIGRATION, MIGRATIONS, type Migration } from "../migrations.ts";
import { owner, type OwnerAuth } from "../owner.ts";
import { onlyRecovery } from "../recovery.ts";
import { RunnerApi } from "../runner-api.ts";
import type { SqlRow, SqlValue } from "../sql.ts";
import { OWNER_TOKEN } from "./access.ts";
import { SCHEMA } from "./harness.ts";
import { ENV, FakeAlerts, FakeGitHub, VirtualClock } from "./world.ts";

export interface Build {
  readonly commit: string;
  readonly newer?: boolean; // one migration more than the code of this repository
}

// What a newer build adds: a table, in its migration and in its schema.
const NEWER_TABLE = "CREATE TABLE platform_newer (id INTEGER PRIMARY KEY)";
export const NEWER_MIGRATION: Migration = { version: LATEST_MIGRATION + 1, description: "a newer build's table (server/test/platform.ts)", statements: [NEWER_TABLE] };
const NEWER_SCHEMA = `${SCHEMA}\n${NEWER_TABLE};\n`;

const AUTH: OwnerAuth = { access: null, token_hash: createHash("sha256").update(OWNER_TOKEN).digest("hex") };

interface Running {
  object: { readonly factory: Factory; fetch(req: Request): Promise<Response>; alarm(): Promise<void> };
  ctx: DurableState;
  started: Promise<unknown>;
  live: boolean; // false once it aborted, or another build replaced it: its database calls throw
}

export class Platform {
  readonly clock = new VirtualClock();
  readonly github = new FakeGitHub();
  readonly alerts = new FakeAlerts(this.clock);
  down = false;
  refuseBookmarks = false;
  forgetRestores = false;
  auth: OwnerAuth = AUTH;
  secret = randomBytes(32).toString("hex");
  naming: (() => Promise<unknown> | void) | null = null;
  alarmAt: Ts | null = null; // the alarm the object set last
  readonly aborts: string[] = []; // each abort's reason
  private build: Build;
  private readonly bucket: ObjectBucket | undefined;
  private readonly dir = mkdtempSync(join(tmpdir(), "platform-"));
  private readonly file = join(this.dir, "db.sqlite");
  private db = new DatabaseSync(this.file);
  private object: Running | null = null;
  private bookmarks = 0;
  private restore: { readonly bookmark: string; readonly undo: string } | null = null;

  constructor(build: Build, bucket?: ObjectBucket) {
    this.build = build;
    this.bucket = bucket;
  }

  // A new build: the object stops, and the next request starts it on the new code.
  deploy(build: Build): void {
    this.build = build;
    this.stop();
  }

  private stop(): void {
    if (this.object !== null) this.object.live = false;
    this.object = null;
  }

  // The object's factory, or null: none runs until the next request.
  running(): Factory | null {
    return this.object?.object.factory ?? null;
  }

  async fetch(req: Request): Promise<Response> {
    return (await this.start()).object.fetch(req);
  }

  async alarm(): Promise<void> {
    await (await this.start()).object.alarm();
  }

  // The database file as it is, whether or not an object runs.
  rows(sql: string, ...params: SqlValue[]): SqlRow[] {
    return this.db.prepare(sql).all(...params) as SqlRow[];
  }

  close(): void {
    this.stop();
    this.db.close();
    rmSync(this.dir, { recursive: true, force: true });
  }

  private path(bookmark: string): string {
    return join(this.dir, `${bookmark}.sqlite`);
  }

  private take(): string {
    const b = `bookmark-${++this.bookmarks}`;
    copyFileSync(this.file, this.path(b));
    return b;
  }

  private async start(): Promise<Running> {
    if (this.object === null) {
      if (this.restore !== null) {
        this.db.close();
        copyFileSync(this.file, this.path(this.restore.undo));
        copyFileSync(this.path(this.restore.bookmark), this.file);
        this.db = new DatabaseSync(this.file);
        this.restore = null;
      }
      this.object = this.make();
    }
    const o = this.object;
    await o.started;
    return o;
  }

  private make(): Running {
    const build = this.build;
    const bucket = this.bucket;
    const auth = (): OwnerAuth => this.auth;
    const Base = factoryObject<null>(() => ({
      github: this.github, alerts: this.alerts, clock: this.clock, env: ENV, config_hash: "c".repeat(64), commit: build.commit,
      secret: async () => this.secret,
      schema: build.newer === true ? NEWER_SCHEMA : SCHEMA, migrations: build.newer === true ? [...MIGRATIONS, NEWER_MIGRATION] : MIGRATIONS,
      ...(bucket === undefined ? {} : { export: { bucket } }),
    }));
    // The Worker's routes (server/worker.ts) for the owner and the runners.
    class FactoryObject extends Base {
      private readonly runners = new RunnerApi(this.factory);
      fetch(req: Request): Promise<Response> {
        const path = new URL(req.url).pathname;
        const refused = onlyRecovery(this.factory.tooNew, req.method, path);
        if (refused !== null) return Promise.resolve(refused);
        const answer = path.startsWith("/runner/") ? this.runners.handle(req) : owner(this.factory, auth(), req);
        return answer.catch((err: unknown) => {
          if (err instanceof Refused) return json(503, { error: err.refusals.join("; ") });
          throw err;
        });
      }
    }
    const run = { live: true, started: Promise.resolve() } as Running;
    const alive = () => {
      if (!run.live) throw new Error("the object was reset");
    };
    const history = () => {
      alive();
      if (this.down) throw new Error("the history cannot be reached");
    };
    run.ctx = {
      storage: {
        sql: {
          exec: (query: string, ...bindings: SqlValue[]) => {
            alive();
            let rows: SqlRow[];
            try {
              rows = this.db.prepare(query).all(...bindings) as SqlRow[];
            } catch (err) {
              // As the platform says it (server/sql.ts durableSql).
              if (((err as { errcode?: number }).errcode ?? 0) % 256 === 19) throw new Error(`SQLITE_CONSTRAINT: ${(err as Error).message}`);
              throw err;
            }
            return { [Symbol.iterator]: () => rows[Symbol.iterator](), toArray: () => rows };
          },
        },
        transactionSync: <R>(fn: () => R): R => {
          alive();
          this.db.exec("BEGIN");
          try {
            const r = fn();
            this.db.exec("COMMIT");
            return r;
          } catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
          }
        },
        setAlarm: async (at: number) => {
          alive();
          this.alarmAt = at;
        },
        getCurrentBookmark: async () => {
          history();
          await this.naming?.();
          return this.take();
        },
        onNextSessionRestoreBookmark: async (bookmark: string) => {
          history();
          if (this.refuseBookmarks || !/^bookmark-\d+$/.test(bookmark) || !existsSync(this.path(bookmark))) throw new Error(`no such bookmark: ${bookmark}`);
          const undo = `bookmark-${++this.bookmarks}`;
          if (!this.forgetRestores) this.restore = { bookmark, undo };
          return undo;
        },
      },
      blockConcurrencyWhile: <R>(fn: () => Promise<R>): Promise<R> => {
        const p = fn();
        run.started = p;
        return p;
      },
      waitUntil: (work: Promise<unknown>) => void work.catch(() => undefined),
      abort: (reason?: string) => {
        if (!run.live) return;
        this.aborts.push(reason ?? "");
        if (this.object === run) this.stop();
        else run.live = false;
      },
    };
    run.object = new FactoryObject(run.ctx, null);
    return run;
  }
}

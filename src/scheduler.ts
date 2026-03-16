import { createDebugLogger } from "./debug.ts";
import type { JobRecord, SchedulerStatus } from "./types.ts";

export class Scheduler {
  private readonly logger = createDebugLogger("scheduler");

  private intervalId: ReturnType<typeof setInterval> | null = null;
  private tickInProgress = false;
  private lastTickAt: string | null = null;

  public constructor(
    private readonly pollIntervalMs: number,
    private readonly getDueJobs: (nowIso: string) => Promise<JobRecord[]>,
    private readonly runJob: (job: JobRecord) => Promise<void>
  ) {}

  public start(): void {
    if (this.intervalId) {
      return;
    }

    this.logger.log("start", {
      pollIntervalMs: this.pollIntervalMs
    });
    this.intervalId = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);

    void this.tick();
  }

  public stop(): void {
    if (!this.intervalId) {
      return;
    }

    this.logger.log("stop");
    clearInterval(this.intervalId);
    this.intervalId = null;
  }

  public getStatus(): SchedulerStatus {
    return {
      active: this.intervalId !== null,
      pollIntervalMs: this.pollIntervalMs,
      tickInProgress: this.tickInProgress,
      lastTickAt: this.lastTickAt
    };
  }

  private async tick(): Promise<void> {
    if (this.tickInProgress) {
      this.logger.log("tick_skipped", {
        reason: "tick already in progress"
      });
      return;
    }

    this.tickInProgress = true;
    this.lastTickAt = new Date().toISOString();
    this.logger.log("tick_started", {
      at: this.lastTickAt
    });

    try {
      const dueJobs = await this.getDueJobs(this.lastTickAt);
      this.logger.log("tick_due_jobs", {
        count: dueJobs.length,
        jobIds: dueJobs.map((job) => job.id)
      });

      for (const job of dueJobs) {
        await this.runJob(job);
      }
    } finally {
      this.tickInProgress = false;
      this.logger.log("tick_completed", {
        at: new Date().toISOString()
      });
    }
  }
}

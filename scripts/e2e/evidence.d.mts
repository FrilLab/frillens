export interface QaScenarioRecord {
  name: string;
  group?: string;
  status: "passed" | "failed" | "skipped";
  durationMs?: number;
  expected?: string;
  observed?: string;
  screenshots?: string[];
  consoleErrors?: string[];
  workerErrors?: string[];
  wasmEvidence?: Record<string, unknown> | null;
  downloadValidation?: Record<string, unknown> | null;
  diagnostics?: string | null;
}

export class QaEvidenceRecorder {
  constructor(opts: {
    rootDir: string;
    profile: string;
    browserVersion?: string;
    commitSha?: string;
  });
  setBrowserVersion(version: string): void;
  screenshotPath(filename: string): string;
  writeDiagnostic(filename: string, content: unknown): string;
  recordMetric(name: string, value: unknown): void;
  addScenario(record: QaScenarioRecord): void;
  finalize(): {
    resultsPath: string;
    summaryPath: string;
    metricsPath: string;
    payload: {
      schemaVersion: number;
      automated: boolean;
      manualReviewNote: string;
      profile: string;
      commitSha: string;
      browserVersion: string;
      counts: { total: number; passed: number; failed: number; skipped: number };
      scenarios: QaScenarioRecord[];
    };
  };
}

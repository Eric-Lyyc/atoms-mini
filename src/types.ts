export enum ProjectKind {
  Real = 'real',
  Replay = 'replay',
}

export enum ComposerMode {
  Build = 'build',
  Plan = 'plan',
}

export type ComposerSettings = { mode: ComposerMode; race: boolean };

export enum RunStatus {
  Running = 'running',
  Comparing = 'comparing',
  Done = 'done',
  Failed = 'failed',
  Interrupted = 'interrupted',
}

export enum Direction {
  Single = 'single',
  A = 'a',
  B = 'b',
}

export enum Action {
  Create = 'create',
  Iterate = 'iterate',
  Repair = 'repair',
}

export type Artifact = {
  title: string;
  plan: string[];
  summary: string;
  html: string;
  limitations: string[];
};

export type Metrics = {
  model: string;
  elapsedMs: number;
  checks: number;
  usage?: {input: number; output: number};
  repaired?: boolean;
};

export type Result = { artifact: Artifact; metrics: Metrics };
export type Candidate = { direction: Direction; model?: string; result?: Result; error?: string; diagnostic?: string; elapsedMs?: number; checks?: number };

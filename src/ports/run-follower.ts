export type RunUpdate = { state: string | null; lines: string[] };

export interface RunFollower {
  followRun(runDir: string, onUpdate: (update: RunUpdate) => void): () => void;
  followRuns(home: string, onChange: () => void): () => void;
}

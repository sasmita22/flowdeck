export interface RunLock {
  withLock<T>(runDir: string, work: () => Promise<T>): Promise<T>;
}

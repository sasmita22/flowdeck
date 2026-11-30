type EndableSessions = {
  has(name: string): Promise<boolean>;
  stop(name: string): Promise<void>;
};

export async function endIfStillThere(sessions: EndableSessions, name: string): Promise<void> {
  if (!(await sessions.has(name))) return;
  try {
    await sessions.stop(name);
  } catch (error) {
    if (await sessions.has(name)) throw error;
  }
}

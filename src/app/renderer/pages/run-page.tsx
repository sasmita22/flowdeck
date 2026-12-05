import { useEffect } from "react";
import { useStore } from "zustand";
import type { StoreApi } from "zustand/vanilla";
import type { DisplayStatus } from "../../../core/run/display.js";
import type { WorkspaceRunDetail } from "../../../core/run/listing.js";
import { statusBadge } from "../canvas/status-look.js";
import { ItemMenu } from "../item-menu.js";
import type { NavState } from "../nav-store.js";
import type { RunState } from "../run-store.js";
import { pageTestIds } from "../test-ids.js";

type Step = WorkspaceRunDetail["steps"][number];

export const runTone: Record<WorkspaceRunDetail["status"], string> = {
  running: "live",
  done: "ok",
  failed: "fail",
  stopped: "quiet",
};

const stepLook: Record<Step["state"], DisplayStatus> = {
  done: "done",
  failed: "failed",
  next: "running",
  waiting: "not-started",
};

export const runNameOf = (runId: string): string => runId.slice(runId.indexOf("/") + 1);

function Steps({ steps }: { steps: readonly Step[] }) {
  return (
    <ol className="fd-run-steps" data-testid={pageTestIds.runSteps}>
      {steps.map((step) => {
        const { label, color } = statusBadge(stepLook[step.state]);
        return (
          <li
            key={step.node}
            className="fd-card"
            data-testid={pageTestIds.runStep(step.node)}
            data-state={step.state}
          >
            <span>{step.node}</span> <span style={{ color }}>{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

function Sessions({ sessions }: { sessions: WorkspaceRunDetail["sessions"] }) {
  if (sessions.length === 0) return null;
  return (
    <section className="fd-section" aria-label="Sessions">
      <h2>Sessions</h2>
      <ol className="fd-run-steps" data-testid={pageTestIds.runSessions}>
        {sessions.map((session) => (
          <li
            key={session.name}
            className="fd-card"
            data-testid={pageTestIds.runSession(session.name)}
            data-state={session.state}
          >
            <span>{session.name}</span> <span>{session.state}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Events({ events }: { events: WorkspaceRunDetail["events"] }) {
  return (
    <section className="fd-section" aria-label="Events">
      <h2>Events</h2>
      <ol className="fd-file-content" data-testid={pageTestIds.runEvents}>
        {events.map((line, index) => (
          <li key={index}>
            {line.at} {line.event ?? "event"}
          </li>
        ))}
      </ol>
    </section>
  );
}

function Resume({ command }: { command: string | null }) {
  if (command === null) {
    return (
      <p className="fd-page-note" data-testid={pageTestIds.runResumeCommand}>
        not started
      </p>
    );
  }
  return (
    <div className="fd-page-bar">
      <code className="fd-hash" data-testid={pageTestIds.runResumeCommand}>
        {command}
      </code>
      <button
        className="fd-btn"
        data-testid={pageTestIds.runResumeCopy}
        title="Copy the command that resumes this run in a terminal"
        onClick={() => void navigator.clipboard.writeText(command)}
      >
        Copy
      </button>
    </div>
  );
}

export function RunPage({
  runId,
  nav,
  run,
}: {
  runId: string;
  nav: StoreApi<NavState>;
  run: StoreApi<RunState>;
}) {
  const detail = useStore(run, (state) => state.runDetails[runId]);

  useEffect(() => run.getState().watchRun(runId), [run, runId]);

  return (
    <>
      <header className="fd-title-row">
        <nav className="fd-crumbs" aria-label="Breadcrumb">
          <button
            className="fd-crumb"
            data-testid={pageTestIds.runBack}
            onClick={() => nav.getState().go({ name: "runs" })}
          >
            Runs
          </button>
          <span aria-hidden="true">/</span>
          <span className="fd-flow-title" data-testid={pageTestIds.title}>
            {runNameOf(runId)}
          </span>
        </nav>
        {detail !== undefined && (
          <span
            className={`fd-badge fd-badge-${runTone[detail.status]}`}
            data-testid={pageTestIds.runPageStatus}
            data-status={detail.status}
          >
            {detail.status}
          </span>
        )}
        <div className="fd-title-actions">
          {detail?.status === "running" && (
            <button
              className="fd-btn"
              data-testid={pageTestIds.runStop}
              title="Stop the run; its terminal session refuses the next step"
              onClick={() => void run.getState().stop(runId)}
            >
              Stop
            </button>
          )}
          <ItemMenu
            run={run}
            menuKey={`run-page:${runId}`}
            triggerTestId={pageTestIds.runPageMenu}
            label="Run actions"
            items={[
              {
                testId: pageTestIds.runPageDelete,
                label: "Delete",
                onSelect: () =>
                  void run.getState().askDelete({ kind: "run", id: runId, from: "run-page" }),
              },
            ]}
          />
        </div>
      </header>
      {detail !== undefined && (
        <div className="fd-main">
          <div className="fd-run-stages">
            <p className="fd-page-note" data-testid={pageTestIds.runBrief}>
              {detail.brief}
            </p>
            <Resume command={detail.resumeCommand} />
            <Steps steps={detail.steps} />
            <Sessions sessions={detail.sessions} />
            <Events events={detail.events} />
          </div>
        </div>
      )}
    </>
  );
}

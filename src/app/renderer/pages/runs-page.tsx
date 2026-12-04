import { useEffect } from "react";
import { useStore } from "zustand";
import type { StoreApi } from "zustand/vanilla";
import type { WorkspaceRunSummary } from "../../../core/run/listing.js";
import { ItemMenu } from "../item-menu.js";
import { arrange, type NavState } from "../nav-store.js";
import { runBuildOptions, runsOfBuild, type RunState } from "../run-store.js";
import { pageTestIds } from "../test-ids.js";
import { Empty, PageHead } from "./page-head.js";
import { runTone } from "./run-page.js";

export function RunRow({
  card,
  run,
  onOpen,
}: {
  card: WorkspaceRunSummary;
  run: StoreApi<RunState>;
  onOpen(): void;
}) {
  return (
    <article className="fd-card" data-testid={pageTestIds.runCard(card.id)}>
      <div className="fd-card-top">
        <button
          className="fd-card-name"
          data-testid={pageTestIds.runOpen(card.id)}
          title="Open this run"
          onClick={onOpen}
        >
          {card.ticket} <span className="fd-muted">{card.buildName}</span>
        </button>
        <span
          className={`fd-badge fd-badge-${runTone[card.status]}`}
          data-testid={pageTestIds.runResult(card.id)}
          data-status={card.status}
        >
          {card.status}
        </span>
        <ItemMenu
          run={run}
          menuKey={`run:${card.id}`}
          triggerTestId={pageTestIds.runMenu(card.id)}
          label="Run actions"
          items={[
            {
              testId: pageTestIds.runDelete(card.id),
              label: "Delete",
              onSelect: () =>
                void run.getState().askDelete({ kind: "run", id: card.id, from: "runs" }),
            },
          ]}
        />
      </div>
      <div className="fd-card-meta">
        <span data-testid={pageTestIds.runCardStep(card.id)}>
          {card.step === null ? "not started" : `step ${card.step}`}
        </span>
      </div>
    </article>
  );
}

export function RunsPage({ nav, run }: { nav: StoreApi<NavState>; run: StoreApi<RunState> }) {
  const runs = useStore(run, (state) => state.runs);
  const query = useStore(nav, (state) => state.query);
  const sort = useStore(nav, (state) => state.sort);
  const runsBuild = useStore(nav, (state) => state.runsBuild);
  const cards = arrange(runsOfBuild(runs, runsBuild), { query, sort }, (card) => card.ticket);

  useEffect(() => run.getState().watchRuns(), [run]);

  return (
    <>
      <PageHead
        title="Runs"
        nav={nav}
        searchLabel="Search runs"
        action={
          <select
            className="fd-select"
            data-testid={pageTestIds.runsBuildFilter}
            aria-label="Build"
            value={runsBuild ?? ""}
            onChange={(event) =>
              nav
                .getState()
                .setRunsBuild(event.target.value === "" ? undefined : event.target.value)
            }
          >
            <option value="">All builds</option>
            {runBuildOptions(runs).map((option) => (
              <option key={option.buildId} value={option.buildId}>
                {option.label}
              </option>
            ))}
          </select>
        }
      />
      {runs.length === 0 && (
        <Empty>No runs yet. Start one from a build's workspace terminal.</Empty>
      )}
      <div className="fd-cards">
        {cards.map((card) => (
          <RunRow
            key={card.id}
            card={card}
            run={run}
            onOpen={() => nav.getState().go({ name: "run", runId: card.id })}
          />
        ))}
      </div>
    </>
  );
}

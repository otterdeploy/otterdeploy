import { useEffect, useRef, useState } from "react";
import {
  Outlet,
  createFileRoute,
  useChildMatches,
  useLoaderData,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { and, eq, useLiveQuery } from "@tanstack/react-db";
import { AnimatePresence } from "motion/react";
import { ReactFlowProvider, useReactFlow, type NodeChangeset } from "@xyflow/react";

import { GraphContextMenu } from "@/features/projects/components/graph/graph-context-menu";
import { type XY } from "@/features/projects/components/graph/layout-graph";
import {
  isRemoving,
  isResourceFlowNode,
  type ResourceFlowNode,
} from "@/features/projects/components/graph/resource-node-types";
import { useResourceOverlay } from "@/features/projects/components/new-resource/overlay-provider";
import {
  PANEL_COLLAPSED_HEIGHT,
  // StackCodePanel, (parked with the drawer mount below; re-add together)
  useStackPanelState,
  type StackPanelState,
} from "@/features/projects/components/stack";
import { prefetchDependencySubset } from "@/features/projects/data/dependencies";
import { projectIdBySlug } from "@/features/projects/data/project";
import { inActiveEnvironment } from "@/features/shell/environment-scope";
import { useActiveEnvironment } from "@/features/shell/use-active-environment";
import { prefetchResourceSubset, resourceCollection } from "@/features/resources/data/resource";
import { orpc } from "@/shared/server/orpc";

import {
  focusNodeInView,
  preloadNodeRoute,
  useDetailPanelRefit,
  useFocusOpenResource,
  useRevealNewNodes,
} from "./-components/graph-camera";
import { useGraphContextMenu } from "./-components/graph-context-menu-actions";
import { usePlacedNodes } from "./-components/graph-extent";
import { GraphFlow } from "./-components/graph-flow";
import { useGraphModel } from "./-components/graph-model";
import { GraphNodeDialogs } from "./-components/graph-node-dialogs";
import { commitNodeDrop, resolveDroppedPositions } from "./-components/laid-out-nodes";
import { canvasEnvSlug, canvasNodeTarget } from "./-components/canvas-links";
import { GraphPanelShell } from "./-components/panel-shell";
import { graphFitPadding } from "./-components/graph-fit";

export const Route = createFileRoute("/_app/$orgSlug/_shell/projects/$projectSlug/_canvas")({
  component: RouteComponent,
  staticData: { crumb: "Graph" },
  // The canvas is a pathless layout: it stays mounted across the project's
  // index (default environment), `/$env`, an open resource (`/$env/r/$id/…`)
  // and an open preview (`/previews/$id/…`), so moving between them swaps the
  // drawer instead of rebuilding the graph.
  //
  // Warm the graph's two on-demand collections (resources + dependency edges)
  // on hover (intent-preload). The prefetch helpers write under the exact
  // subset keys the collections read, so the canvas's first load renders from
  // cache. Prefetched for the default/main environment (environmentId
  // undefined): resolving the active `?env=` in a loader isn't worth the
  // complexity; a non-main view just fetches on mount as before. Non-blocking
  // + best-effort; `projectIdBySlug` is populated because the parent
  // `$projectSlug` layout loader awaits `projectCollection.preload()`.
  loader: ({ params }) => {
    const projectId = projectIdBySlug(params.projectSlug);
    if (!projectId) return;
    prefetchResourceSubset(projectId);
    prefetchDependencySubset(projectId);
  },
});

function RouteComponent() {
  // AnimatePresence only sees its DIRECT children, so the drawer is rendered
  // conditionally: present while a child route matches, absent otherwise. That
  // presence flip is what lets it slide out before unmounting.
  //
  // What it is deliberately NOT keyed on is *which* child matched. Keying by
  // pathname made every resource-to-resource click a full exit + re-enter:
  // panel A slid away, then panel B slid back in, when the drawer never left
  // the screen conceptually. It animates once on open and once on close; a
  // switch between resources just swaps the Outlet's contents inside the
  // already-open drawer.
  // The index routes (`/projects/$p`, `/projects/$p/$env`) are children too,
  // but they open nothing: only a route that declares `drawer` does.
  const childMatches = useChildMatches();
  const panelOpen = childMatches.some((m) => m.staticData.drawer === true);
  const { orgSlug, projectSlug } = Route.useParams();
  const { project } = useLoaderData({ from: "/_app/$orgSlug/_shell/projects/$projectSlug" });

  // Whether the project has ever had any resources. Drives the stack
  // drawer's first-visit-ever default (see use-panel-state). A brand-new
  // project has nothing but boilerplate YAML to show, so the drawer starts
  // collapsed instead of covering the empty-state CTA. `status` guards the
  // cold-load window so an existing project's resources (not synced yet)
  // don't get misread as "empty" and wrongly seed a collapsed default.
  const activeEnv = useActiveEnvironment(project.id);
  const { data: resourceRows, status: resourceStatus } = useLiveQuery(
    (q) =>
      q
        .from({ r: resourceCollection })
        .where(({ r }) =>
          and(eq(r.projectId, project.id), inActiveEnvironment(r.environmentId, activeEnv)),
        ),
    [project.id, activeEnv.id, activeEnv.isMain],
  );
  const hasResources = resourceStatus !== "loading" && resourceRows.length > 0;

  // Drawer state (open/tab/height, persisted per project) lives here so the
  // canvas can lift its bottom-anchored chrome above the drawer's footprint.
  const panel = useStackPanelState(project.id, hasResources);

  return (
    // No inset padding / rounded frame on a phone: at 375px the 12px gutter
    // and the border are pure loss, and the canvas wants every pixel. The
    // canvas has no title bar, so the page is named for screen readers only.
    <div className="relative flex flex-1 overflow-hidden p-0 sm:p-3">
      <h1 className="sr-only">Project graph</h1>
      <div className="relative flex-1 overflow-hidden border-0 sm:rounded-2xl sm:border">
        <ReactFlowProvider>
          {/* While the stack-code drawer is parked (below), the canvas sees a
              permanently closed zero-height drawer so its bottom chrome sits
              at the bottom edge instead of floating above a drawer that isn't
              rendered. Revert to `panel={panel}` when the drawer returns. */}
          <GraphCanvas panel={{ ...panel, open: false, occupiedHeight: 0 }} />
          {/* The `top-10` gap exists to clear the floating canvas toolbar; on a
              phone the drawer covers the whole canvas instead, so it starts at
              the top edge. */}
          <div className="pointer-events-none absolute inset-0 top-0 z-10 flex size-full items-end justify-end sm:top-10">
            <AnimatePresence>
              {panelOpen ? (
                // The drawer itself is OURS, not the child route's. See
                // panel-shell.tsx. The child routes set `pendingMs: 0`, so
                // `panelOpen` flips the moment a node is clicked and the drawer
                // starts sliding in while the child is still pending; its
                // skeleton renders inside this already-animating shell.
                <GraphPanelShell
                  key="graph-panel"
                  orgSlug={orgSlug}
                  projectSlug={projectSlug}
                  envSlug={canvasEnvSlug(activeEnv.slug)}
                >
                  <Outlet />
                </GraphPanelShell>
              ) : null}
            </AnimatePresence>
          </div>
          {/* Stack-code drawer parked (owner call, 2026-08-18): hidden, not
              deleted. Restore by un-commenting this line and its import.
          <StackCodePanel projectId={project.id} projectSlug={projectSlug} panel={panel} />
          */}
        </ReactFlowProvider>
      </div>
    </div>
  );
}

function GraphCanvas({ panel }: { panel: StackPanelState }) {
  const navigate = useNavigate();
  const router = useRouter();
  const { orgSlug, projectSlug } = Route.useParams();
  const { project } = useLoaderData({ from: "/_app/$orgSlug/_shell/projects/$projectSlug" });
  const activeEnv = useActiveEnvironment(project.id);
  const envSlug = canvasEnvSlug(activeEnv.slug);
  const { setCenter, fitView, getViewport } = useReactFlow();
  const overlay = useResourceOverlay();

  const { liveNodes, liveEdges, traffic } = useGraphModel(project, activeEnv);

  // Lay out with both nodes and edges so dagre ranks consumers above their
  // dependencies (routes → services → databases), but only when the topology
  // actually changes, and even then without disturbing already-placed nodes.
  // Two problems this guards against:
  //   1. The manifest diff polls every 5s and task statuses tick constantly;
  //      re-running dagre on each one repacked the whole graph and made
  //      unrelated nodes jitter. A topology signature (node id set + edges)
  //      gates relayout to genuine add/remove only.
  //   2. Even on a real add (staging a create → a ghost node appears), a full
  //      relayout shoved existing services aside, yanking the node a detail
  //      panel was anchored on. incrementalLayout pins existing nodes and only
  //      places the new one.
  // Cached positions accumulate across topology changes; mutating a ref during
  // render is React's sanctioned render-cache pattern (idempotent per sig).
  // Seed from the project's persisted layout so saved positions render on the
  // first paint and dagre only auto-places nodes that have never been arranged.
  const layoutCache = useRef<{ sig: string; positions: Map<string, XY> }>({
    sig: "",
    positions: new Map(Object.entries(project.graphLayout ?? {})),
  });

  // Operator drag overrides. dagre still computes the initial layout, but once
  // a node is dragged we honor that placement for the rest of the session,
  // layering it over dagre's position. React Flow is a controlled graph here
  // (we own the `nodes` prop), so a drag only sticks if we capture its position
  // change and feed it back. Otherwise the next poll-driven render snaps the
  // node home. Kept in state so a drag re-renders.
  const [dragged, setDragged] = useState<Map<string, XY>>(
    () => new Map(Object.entries(project.graphLayout ?? {})),
  );
  // True while a node is actively being dragged. The graph polls every 5s
  // (diff / resources / tasks) and each poll rebuilds the node list; if one
  // lands mid-drag it swaps the node set under React Flow and the node you're
  // holding unmounts then remounts. The fast-drag flicker. While dragging we
  // freeze the rendered set so no poll can add/remove a node until you drop.
  const [dragging, setDragging] = useState(false);

  const onNodesChange = (changes: NodeChangeset) => {
    // Minimap can't draw a node it has no size for; a controlled graph only
    // learns sizes from these changes. See graph-extent.ts.
    captureDimensions(changes);
    // This graph is controlled: React Flow does NOT move the dragged node on its
    // own here. It only tracks the cursor if we feed each position change back
    // into the `nodes` prop. So we must capture per-frame positions. The cost of
    // that (re-rendering) is contained elsewhere: `laidOutNodes` keeps every
    // non-dragged node's object reference stable, and the node renderers are
    // memoized, so only the dragged card's transform updates. Its contents
    // don't re-render.
    setDragged((prev) => {
      let next = prev;
      for (const c of changes) {
        if (c.type === "position" && c.position) {
          if (next === prev) next = new Map(prev);
          next.set(c.id, c.position);
          // Mirror into the layout cache so a later incremental relayout
          // (on a real topology change) pins from where the operator left it.
          layoutCache.current.positions.set(c.id, c.position);
        }
      }
      return next;
    });
    for (const c of changes) {
      if (c.type === "position" && typeof c.dragging === "boolean") {
        setDragging(c.dragging);
      }
    }
  };

  // Last node set we handed React Flow. Reused while dragging so a mid-drag
  // poll can't churn the array (render-cache ref pattern, like layoutCache).
  const renderedNodesRef = useRef<typeof liveNodes>([]);

  // Distinguishes a drag from a click so a drag doesn't open the detail panel.
  // Set on drag-start, checked in onNodeClick, cleared a frame after drag-stop
  // (the synthetic click some browsers fire on mouseup runs before that frame,
  // so it still sees the flag; the next genuine click does not).
  const didDragRef = useRef(false);

  // Measure → place (dagre + drags, then the no-overlap guarantee) → bound.
  // See graph-extent.ts / laid-out-nodes.ts; kept in one hook because the order
  // between those three matters.
  const {
    nodes: boundedNodes,
    nodeExtent,
    translateExtent,
    measured,
    captureDimensions,
  } = usePlacedNodes({ dragging, dragged, liveNodes, liveEdges, renderedNodesRef, layoutCache });

  const panelOpen = useDetailPanelRefit(fitView);
  // A node created after load lands wherever dagre puts it, which is often
  // outside the current viewport: reveal it instead of leaving the operator
  // to hunt for a card they were just told was created.
  useRevealNewNodes(boundedNodes, fitView, getViewport);
  // Pan to whatever the drawer is showing, however it was opened. See the
  // hook: `openNode` below only navigates, this is what moves the camera.
  useFocusOpenResource(boundedNodes, setCenter);

  // A resource panel (or preview/deployment overlay) is open. Collapse the
  // bottom drawer so its content isn't squeezed into a ~6-line sliver behind
  // the panel. The operator's real open/closed preference is untouched in
  // storage; this only overrides what's rendered while a panel covers it.
  const effectivePanel: StackPanelState = panelOpen
    ? { ...panel, open: false, occupiedHeight: PANEL_COLLAPSED_HEIGHT }
    : panel;

  // Auto fit-view the first time any node (real or staged-ghost) appears:
  // React Flow's `fitView` prop only fires once, on the canvas's initial
  // mount, so a project that starts empty (or a fresh ghost created after
  // mount) never gets framed and the lone new card renders at whatever zoom
  // the empty canvas happened to be at (the "huge first node" glitch).
  const hadNodesRef = useRef(boundedNodes.length > 0);
  useEffect(() => {
    const hasNodes = boundedNodes.length > 0;
    if (hasNodes && !hadNodesRef.current) {
      requestAnimationFrame(() => void fitView({ padding: graphFitPadding(), duration: 300 }));
    }
    hadNodesRef.current = hasNodes;
  }, [boundedNodes.length, fitView]);

  // Shared by the node click handler and the context menu's "Open" item.
  // Same navigation, same pending-delete guard, same preview-satellite branch.
  //
  // ONE history entry per open: the first click pushes, every click while the
  // drawer is already open replaces. Back then closes the panel, rather than
  // walking every card you looked at (tabs and member switches replace too).
  const openNode = (node: ResourceFlowNode) => {
    if (isRemoving(node.data.pending)) return;
    const target = canvasNodeTarget(node);
    if (target === null) return;
    if (target.kind === "preview") {
      focusNodeInView(node, setCenter);
      void navigate({
        to: "/$orgSlug/projects/$projectSlug/previews/$previewId",
        params: { orgSlug, projectSlug, previewId: target.previewId },
        replace: panelOpen,
      });
      return;
    }
    void navigate({
      to: "/$orgSlug/projects/$projectSlug/$envSlug/r/$resourceId",
      params: { resourceId: target.resourceId, orgSlug, projectSlug, envSlug },
      replace: panelOpen,
    });
  };

  // Right-click menus (node + empty canvas): state/mutations live in a
  // sibling hook so this component stays under the line/complexity caps.
  const contextMenu = useGraphContextMenu({
    projectId: project.id,
    orgSlug,
    projectSlug,
    envSlug,
    navigate,
    fitView,
    overlay,
    openNode,
  });

  // Re-run layout: forget every operator-dragged position (local caches +
  // the persisted project layout via `replace: true`) so the next render's
  // dagre pass owns placement again, then refit. The server write is
  // best-effort: the local reset already re-laid the graph.
  const onRelayout = () => {
    layoutCache.current = { sig: "", positions: new Map() };
    setDragged(new Map());
    void orpc.project.saveGraphLayout
      .call({ id: project.id, positions: {}, replace: true })
      .catch(() => {});
    requestAnimationFrame(() => {
      void fitView({ padding: graphFitPadding(), duration: 400 });
    });
  };

  return (
    <>
      <GraphFlow
        nodes={boundedNodes}
        nodeExtent={nodeExtent}
        translateExtent={translateExtent}
        edges={liveEdges}
        traffic={traffic}
        onRelayout={onRelayout}
        onNewService={() => overlay.setOpen(true)}
        bottomInset={effectivePanel.occupiedHeight}
        onNodesChange={onNodesChange}
        onNodeDragStart={() => {
          didDragRef.current = true;
          // Drag begins → get the right-hand detail panel out of the way.
          if (panelOpen) {
            void navigate({
              to: "/$orgSlug/projects/$projectSlug/$envSlug",
              params: { orgSlug, projectSlug, envSlug },
            });
          }
        }}
        onNodeDragStop={(_event, node, nodes) => {
          // Clear the drag flag a frame later so the synthetic click that may
          // follow mouseup still sees it (and doesn't reopen the panel).
          requestAnimationFrame(() => {
            didDragRef.current = false;
          });
          // Bounce the dropped card(s) to the nearest clear spot so a drop never
          // leaves an overlap. Moves ONLY the card(s) you dropped; every other
          // node is a fixed obstacle. Multi-select drags carry every dragged
          // node in `nodes`. Committing (local + best-effort persist) is a
          // sibling helper so this handler stays a one-liner. See
          // laid-out-nodes.ts.
          const moved = nodes.length > 0 ? nodes : [node];
          const resolved = resolveDroppedPositions(renderedNodesRef.current, moved, measured);
          commitNodeDrop({ projectId: project.id, moved, resolved, layoutCache, setDragged });
        }}
        onNodeMouseEnter={(_event, node) => preloadNodeRoute(node, router, { orgSlug, projectSlug, envSlug })}
      onNodeClick={(_event, node) => {
        // A drag just ended. Don't treat its mouseup as a click that would
        // reopen the panel.
        if (didDragRef.current) return;
        if (isResourceFlowNode(node)) openNode(node);
      }}
      onNodeContextMenu={contextMenu.onNodeContextMenu}
      onPaneContextMenu={contextMenu.onPaneContextMenu}
    />
      <GraphContextMenu
        target={contextMenu.target}
        onOpenChange={contextMenu.onOpenChange}
        actions={contextMenu.actions}
      />
      <GraphNodeDialogs projectId={project.id} nodes={liveNodes} menu={contextMenu} />
    </>
  );
}

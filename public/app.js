(() => {
  "use strict";

  const tabs = ["overview", "commentary", "scorecard", "predictions", "chat"];
  const tabLabels = {
    overview: "Overview",
    commentary: "Commentary",
    scorecard: "Scorecard",
    predictions: "Predictions",
    chat: "Chat",
  };
  const state = {
    route: null,
    matches: [],
    matchesLoaded: false,
    matchesLoading: false,
    matchesError: "",
    matchesStale: false,
    feedStatus: {
      enabled: false,
      lastUpdatedAt: null,
      stale: false,
      error: null,
    },
    activeMatchId: null,
    match: null,
    matchLoading: false,
    matchError: "",
    feedError: "",
    balls: [],
    ballSeqs: new Set(),
    lastSeq: 0,
    scoreSeq: 0,
    summaries: [],
    leaderboard: [],
    leaderboardError: "",
    chat: [],
    chatIds: new Set(),
    socket: null,
    socketEpoch: 0,
    reconnectTimer: null,
    reconnectDelay: 500,
    connection: "disconnected",
    scorecardInnings: null,
    selectedBucket: "0-5",
    predictionPending: false,
    predictionMessage: null,
    chatPending: false,
    chatMessage: null,
    askPending: false,
    askMessage: null,
    authMode: "login",
    authPending: false,
    authMessage: null,
    adminPending: false,
    adminMessage: null,
    createMatchOpen: false,
    createMatchPending: false,
    createMatchMessage: null,
    token: localStorage.getItem("krikbuzz-token"),
    user: readStoredUser(),
  };

  const app = document.getElementById("app");
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [
    ...root.querySelectorAll(selector),
  ];

  function readStoredUser() {
    try {
      const user = JSON.parse(localStorage.getItem("krikbuzz-user") || "null");
      return user &&
        typeof user.id === "string" &&
        typeof user.name === "string"
        ? user
        : null;
    } catch {
      return null;
    }
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(
      /[&<>"']/g,
      (character) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[character],
    );
  }

  function parseRoute() {
    const pathname = window.location.pathname;
    if (pathname === "/") return { page: "matches" };
    if (pathname === "/account") return { page: "account" };
    const match = pathname.match(/^\/matches\/([^/]+)\/?$/);
    if (match) {
      let id;
      try {
        id = decodeURIComponent(match[1]);
      } catch {
        return { page: "not-found" };
      }
      const requestedTab = new URLSearchParams(window.location.search).get(
        "tab",
      );
      return {
        page: "match",
        id,
        tab: tabs.includes(requestedTab) ? requestedTab : "overview",
      };
    }
    return { page: "not-found" };
  }

  function matchPath(id, tab) {
    const path = `/matches/${encodeURIComponent(id)}`;
    return tab ? `${path}?tab=${encodeURIComponent(tab)}` : path;
  }

  function captureRenderState() {
    const values = new Map();
    for (const element of $$("[data-preserve]", app)) {
      const key = element.dataset.preserve;
      if (element.type === "radio") {
        if (element.checked)
          values.set(key, { type: "radio", value: element.value });
      } else if (element.type === "checkbox") {
        values.set(key, { type: "checkbox", value: element.checked });
      } else {
        values.set(key, { type: "value", value: element.value });
      }
    }
    const active =
      document.activeElement && app.contains(document.activeElement)
        ? document.activeElement
        : null;
    let selection = null;
    if (active && typeof active.selectionStart === "number") {
      selection = { start: active.selectionStart, end: active.selectionEnd };
    }
    return {
      values,
      activeId: active && active.id,
      selection,
    };
  }

  function restoreRenderState(snapshot) {
    for (const element of $$("[data-preserve]", app)) {
      const saved = snapshot.values.get(element.dataset.preserve);
      if (!saved) continue;
      if (saved.type === "radio")
        element.checked = element.value === saved.value;
      else if (saved.type === "checkbox") element.checked = saved.value;
      else element.value = saved.value;
    }
    if (!snapshot.activeId) return;
    const active = document.getElementById(snapshot.activeId);
    if (!active || active.disabled) return;
    active.focus({ preventScroll: true });
    if (snapshot.selection && typeof active.setSelectionRange === "function") {
      active.setSelectionRange(
        snapshot.selection.start,
        snapshot.selection.end,
      );
    }
  }

  function updateHeader() {
    const route = state.route || parseRoute();
    const matchesLink = document.getElementById("matches-nav");
    const accountLink = document.getElementById("account-link");
    const activeMatchLink = document.getElementById("active-match-nav");
    const userStatus = document.getElementById("user-status");
    const signout = document.getElementById("signout-button");
    if (route.page === "matches")
      matchesLink.setAttribute("aria-current", "page");
    else matchesLink.removeAttribute("aria-current");
    if (route.page === "account")
      accountLink.setAttribute("aria-current", "page");
    else accountLink.removeAttribute("aria-current");
    userStatus.textContent = state.user ? state.user.name : "Guest";
    accountLink.textContent = state.user ? "Account" : "Sign in";
    signout.classList.toggle("hidden", !state.user);

    const current =
      route.page === "match"
        ? state.matches.find((match) => match.id === route.id)
        : state.matches.find(
            (match) => match.status === "LIVE" || match.status === "BREAK",
          );
    if (current) {
      activeMatchLink.href = matchPath(current.id, "overview");
      activeMatchLink.textContent =
        current.title || `${current.homeTeam} vs ${current.awayTeam}`;
      activeMatchLink.classList.remove("hidden");
      if (route.page === "match" && route.id === current.id)
        activeMatchLink.setAttribute("aria-current", "page");
      else activeMatchLink.removeAttribute("aria-current");
    } else {
      activeMatchLink.classList.add("hidden");
      activeMatchLink.removeAttribute("aria-current");
    }
  }

  function render() {
    state.route = parseRoute();
    const snapshot = captureRenderState();
    updateHeader();
    if (state.route.page === "matches") app.innerHTML = renderMatchesPage();
    else if (state.route.page === "match")
      app.innerHTML = renderMatchPage(state.route);
    else if (state.route.page === "account")
      app.innerHTML = renderAccountPage();
    else app.innerHTML = renderNotFoundPage();
    app.setAttribute(
      "aria-busy",
      String(state.matchesLoading || state.matchLoading || state.authPending),
    );
    restoreRenderState(snapshot);
    document.title =
      state.route.page === "match" && state.match
        ? `${state.match.title} — Krikbuzz Live`
        : state.route.page === "account"
          ? "Your account — Krikbuzz Live"
          : state.route.page === "matches"
            ? "Matches — Krikbuzz Live"
            : "Krikbuzz Live";
  }

  function renderMatchesPage() {
    if (state.matchesLoading && !state.matchesLoaded) {
      return '<section class="loading-card" role="status"><span class="spinner" aria-hidden="true"></span><span>Loading available matches…</span></section>';
    }
    if (state.matchesError && !state.matchesLoaded) {
      return `<section class="error-card" role="alert"><div><strong>Matches could not be loaded.</strong><p>${escapeHtml(state.matchesError)}</p><button class="secondary-button" type="button" data-action="retry-matches">Try again</button></div></section>`;
    }
    const matches = state.matches || [];
    const live = matches.filter((match) =>
      ["LIVE", "BREAK", "IN_PROGRESS"].includes(
        String(match.status).toUpperCase(),
      ),
    );
    const upcoming = matches.filter((match) =>
      ["UPCOMING", "SCHEDULED"].includes(String(match.status).toUpperCase()),
    );
    const completed = matches.filter((match) =>
      ["COMPLETED", "FINISHED"].includes(String(match.status).toUpperCase()),
    );
    const other = matches.filter(
      (match) =>
        !live.includes(match) &&
        !upcoming.includes(match) &&
        !completed.includes(match),
    );
    const featuredId = live[0] && live[0].id;
    return `
      <section class="page-intro">
        <div class="page-intro-copy">
          <p class="eyebrow">THE MATCHDAY HUB</p>
          <h1>Cricket, in real time.</h1>
          <p class="page-subtitle">Follow every delivery, read the match as it unfolds, and join the conversation.</p>
        </div>
        <div class="page-intro-actions">
          ${state.matchesLoading ? '<span class="connection-state">Refreshing matches</span>' : ""}
          ${state.user && state.user.role === "admin" ? `<button class="primary-button" type="button" data-action="toggle-create-match" aria-expanded="${state.createMatchOpen}">${state.createMatchOpen ? "Close form" : "Create match"}</button>` : ""}
        </div>
      </section>
      <section class="matches-banner" aria-label="Krikbuzz match centre">
        <div><p class="eyebrow">WELCOME TO KRIKBUZZ LIVE</p><h2>One match. Every moment.</h2><p>Live scores and match features appear here when the server has match data.</p></div>
        <div class="banner-mark" aria-hidden="true">GMK</div>
      </section>
      ${state.user && state.user.role === "admin" && state.createMatchOpen ? renderCreateMatchForm() : ""}
        ${state.feedStatus.enabled ? `<p class="feed-status ${state.feedStatus.stale ? "is-stale" : ""}" role="status">${state.feedStatus.stale ? "Cricket feed is stale" : "Cricket feed"}${state.feedStatus.lastUpdatedAt ? ` · Last updated ${escapeHtml(new Date(state.feedStatus.lastUpdatedAt).toLocaleString())}` : " · Waiting for first update"}${state.feedStatus.error ? ` · ${escapeHtml(state.feedStatus.error)}` : ""}</p>` : ""}
      ${state.matchesError ? `<div class="error-card" role="alert"><p>${escapeHtml(state.matchesError)}</p></div>` : ""}
      <div class="matches-groups">
        ${renderMatchSection("Live", live, featuredId, "No live matches right now.", "Live match data will appear here when available.")}
        ${renderMatchSection("Upcoming", upcoming, null, "No upcoming matches listed.", "The server has not provided any scheduled matches.")}
        ${renderMatchSection("Completed", completed, null, "No completed matches listed.", "Completed results will appear here when the server provides them.")}
        ${other.length ? renderMatchSection("Other matches", other, null, "No other matches.", "Matches with a different server status.") : ""}
        ${matches.length === 0 ? '<p class="muted-copy">No match data is currently available. No scores are being fabricated.</p>' : ""}
      </div>
    `;
  }

  function renderCreateMatchForm() {
    return `
      <section class="surface-card create-match-card" aria-labelledby="create-match-title">
        <div class="surface-card-heading"><div><h2 id="create-match-title">Create a match</h2><p>New matches are visible to everyone in the shared match centre.</p></div></div>
        <form id="create-match-form" class="feature-form">
          <div class="create-match-fields">
            <label class="form-label" for="match-home-team">Home team<input id="match-home-team" class="text-input" name="homeTeam" type="text" maxlength="60" required data-preserve="create-home-team"></label>
            <label class="form-label" for="match-away-team">Away team<input id="match-away-team" class="text-input" name="awayTeam" type="text" maxlength="60" required data-preserve="create-away-team"></label>
            <label class="form-label" for="match-title">Match title<input id="match-title" class="text-input" name="title" type="text" maxlength="120" required data-preserve="create-title"></label>
            <label class="form-label" for="match-format">Format<select id="match-format" class="text-input" name="format" required data-preserve="create-format"><option value="T10">T10</option><option value="T20" selected>T20</option><option value="ODI">ODI</option><option value="TEST">Test</option></select></label>
            <label class="form-label" for="match-start-time">Start time<input id="match-start-time" class="text-input" name="startTime" type="datetime-local" required data-preserve="create-start-time"></label>
            <label class="form-label" for="match-status">Status<select id="match-status" class="text-input" name="status" required data-preserve="create-status"><option value="UPCOMING" selected>Upcoming</option><option value="LIVE">Live</option></select></label>
          </div>
          <div class="inline-actions"><button class="primary-button" type="submit" ${state.createMatchPending ? "disabled" : ""}>${state.createMatchPending ? "Creating…" : "Create match"}</button></div>
          ${renderMessage(state.createMatchMessage)}
        </form>
      </section>
    `;
  }

  function renderMatchSection(
    title,
    matches,
    featuredId,
    emptyTitle,
    emptyText,
  ) {
    const label = title.toLowerCase().replace(/\s+/g, "-");
    return `
      <section class="match-section" aria-labelledby="section-${label}">
        <div class="section-heading"><h2 id="section-${label}">${escapeHtml(title)} <span class="section-count">${matches.length}</span></h2></div>
        ${
          matches.length
            ? `<div class="match-grid">${matches.map((match) => renderMatchCard(match, match.id === featuredId)).join("")}</div>`
            : `<div class="empty-state-card"><div><strong>${escapeHtml(emptyTitle)}</strong><p class="empty-state-copy">${escapeHtml(emptyText)}</p></div></div>`
        }
      </section>
    `;
  }

  function statusLabel(status) {
    const normalized = String(status || "UNKNOWN").toUpperCase();
    if (normalized === "BREAK") return "Innings break";
    if (normalized === "LIVE" || normalized === "IN_PROGRESS") return "Live";
    if (normalized === "SCHEDULED") return "Upcoming";
    return normalized
      .replace(/_/g, " ")
      .toLowerCase()
      .replace(/^\w/, (letter) => letter.toUpperCase());
  }

  function renderMatchCard(match, featured) {
    const live = ["LIVE", "BREAK", "IN_PROGRESS"].includes(
      String(match.status).toUpperCase(),
    );
    const statusClass =
      match.status === "BREAK" ? "is-break" : live ? "is-live" : "";
    const score =
      live && !match.provider
        ? `${match.runs}/${match.wickets} · ${match.overs} ov`
        : "";
    const mainTeam = match.provider
      ? match.homeTeam
      : match.battingTeam || match.homeTeam;
    const otherTeam = match.provider
      ? match.awayTeam
      : match.bowlingTeam || match.awayTeam;
    const supporting =
      match.provider && match.statusText
        ? match.statusText
        : match.startTime
          ? new Date(match.startTime).toLocaleString()
          : String(match.status).toUpperCase() === "UPCOMING" ||
              String(match.status).toUpperCase() === "SCHEDULED"
            ? "Start time not provided"
            : match.updatedAt
              ? `Updated ${new Date(match.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
              : "Match details from live feed";
    return `
      <article class="match-card ${featured ? "match-card-featured" : ""}">
        <div class="match-card-top"><span class="match-title">${escapeHtml(match.title || `${mainTeam} vs ${otherTeam}`)}</span><span class="status-pill ${statusClass}">${escapeHtml(statusLabel(match.status))}</span></div>
        <div class="match-teams">
          <div class="match-team-row"><span class="match-team-name"><span class="team-badge" aria-hidden="true">${escapeHtml(String(mainTeam || "?").slice(0, 1))}</span>${escapeHtml(mainTeam)}</span><span class="match-team-score">${escapeHtml(match.provider ? match.homeScore || "—" : score)}</span></div>
          <div class="match-team-row"><span class="match-team-name"><span class="team-badge" aria-hidden="true">${escapeHtml(String(otherTeam || "?").slice(0, 1))}</span>${escapeHtml(otherTeam)}</span><span class="match-team-score">${escapeHtml(match.provider ? match.awayScore || "—" : live ? "Bowling" : "")}</span></div>
        </div>
        <div class="match-detail"><span>${escapeHtml(supporting)}</span>${live && !match.provider ? `<span>${escapeHtml(match.battingTeam)} batting</span>` : ""}</div>
        <a class="match-card-action" href="${matchPath(match.id, "overview")}" data-nav><span>Open match centre</span><span aria-hidden="true">→</span></a>
      </article>
    `;
  }

  function renderMatchPage(route) {
    if (
      state.matchLoading &&
      state.activeMatchId === route.id &&
      !state.match
    ) {
      return '<section class="loading-card" role="status"><span class="spinner" aria-hidden="true"></span><span>Loading match centre…</span></section>';
    }
    if (!state.match || state.match.id !== route.id) {
      const message =
        state.matchError ||
        (state.matchesLoaded
          ? "This match is not available in the current match feed."
          : "Loading match details…");
      return `
        <section class="not-found">
          <p class="eyebrow">MATCH CENTRE</p><h2>Match unavailable</h2>
          <p>${escapeHtml(message)}</p>
          ${state.matchError ? '<button class="secondary-button" type="button" data-action="retry-match">Try again</button>' : '<span class="spinner" aria-hidden="true"></span>'}
          <div class="inline-actions"><a class="secondary-button" href="/" data-nav>Back to matches</a></div>
        </section>`;
    }
    const match = state.match;
    const summary = matchSummaryForTarget(match);
    const matchTabs = match.provider ? ["overview", "chat"] : tabs;
    const selectedTab = matchTabs.includes(route.tab) ? route.tab : "overview";
    return `
      <div class="match-page">
        <div class="page-intro match-page-intro">
          <div><p class="eyebrow">MATCH CENTRE</p><h1>${escapeHtml(match.title || `${match.homeTeam} vs ${match.awayTeam}`)}</h1><p class="page-subtitle">${match.provider ? "Match-level score data from Cricket Data." : "Ball-by-ball coverage from the match data currently available."}</p></div>
          <a class="text-link" href="/" data-nav>← All matches</a>
        </div>
        ${renderScoreboard(match, summary)}
        <div class="match-tabs" role="tablist" aria-label="Match centre sections" data-tablist>
          ${matchTabs.map((tab) => `<button id="tab-${tab}" class="match-tab" type="button" role="tab" aria-selected="${selectedTab === tab}" aria-controls="tab-panel" tabindex="${selectedTab === tab ? "0" : "-1"}" data-tab="${tab}">${tabLabels[tab]}</button>`).join("")}
        </div>
        ${
          match.provider
            ? `
          <div class="match-layout match-layout-provider">
            <section class="match-primary" id="tab-panel" role="tabpanel" aria-labelledby="tab-${selectedTab}" tabindex="0">
              ${selectedTab === "chat" ? renderChatTab() : renderProviderOverview(match)}
            </section>
          </div>
        `
            : `<div class="match-layout">
          <section class="match-primary" id="tab-panel" role="tabpanel" aria-labelledby="tab-${route.tab}" tabindex="0">
            ${renderTab(selectedTab, match)}
          </section>
          <aside class="match-sidebar" aria-label="Match information">
            ${renderSidebar(selectedTab, match, summary)}
          </aside>
        </div>`
        }
      </div>
    `;
  }

  function renderProviderOverview(match) {
    const updatedAt = match.updatedAt || state.feedStatus.lastUpdatedAt;
    const timestamp = updatedAt
      ? new Date(updatedAt).toLocaleString()
      : "Not updated yet";
    return `
      ${state.feedStatus.stale ? `<div class="error-card" role="alert"><strong>Showing stale cricket data.</strong><p>${escapeHtml(state.feedStatus.error || "The latest feed update failed.")}</p></div>` : ""}
      <section class="surface-card" aria-label="Provider match score">
        <div class="surface-card-heading"><div><h2>Match score</h2><p>${escapeHtml(match.matchType || "Match type not supplied")}</p></div><span class="status-pill ${match.status === "LIVE" ? "is-live" : ""}">${escapeHtml(statusLabel(match.status))}</span></div>
        <div class="match-facts">
          <div class="fact-card"><span class="fact-label">${escapeHtml(match.homeTeam)}</span><span class="fact-value">${escapeHtml(match.homeScore || "Score not supplied")}</span></div>
          <div class="fact-card"><span class="fact-label">${escapeHtml(match.awayTeam)}</span><span class="fact-value">${escapeHtml(match.awayScore || "Score not supplied")}</span></div>
        </div>
        ${match.statusText ? `<p class="scorecard-note">${escapeHtml(match.statusText)}</p>` : ""}
        ${match.startTime ? `<p class="scorecard-note">Scheduled ${escapeHtml(new Date(match.startTime).toLocaleString())}</p>` : ""}
        <p class="scorecard-note">Cricket Data score feed · Last updated ${escapeHtml(timestamp)}</p>
        <p class="scorecard-note">This feed provides match-level scores only; it does not supply ball-by-ball commentary, squads, or scorecards.</p>
      </section>
    `;
  }

  function matchSummaryForTarget(match) {
    if (match.innings !== 2) return null;
    return (
      state.summaries.find(
        (summary) => summary.cycle === match.cycle && summary.innings === 1,
      ) || null
    );
  }

  function renderScoreboard(match, summary) {
    if (match.provider) {
      const updatedAt = match.updatedAt || state.feedStatus.lastUpdatedAt;
      return `
        <section class="scoreboard" aria-label="Match scoreboard">
          <div class="scoreboard-top"><span class="scoreboard-title">${escapeHtml(match.title || `${match.homeTeam} vs ${match.awayTeam}`)}</span><span class="status-pill ${match.status === "LIVE" ? "is-live" : ""}">${escapeHtml(statusLabel(match.status))}</span></div>
          <div class="scoreboard-content provider-scoreboard">
            <div class="score-team"><div class="score-team-label">${escapeHtml(match.homeTeam)}</div><div class="score-team-number">${escapeHtml(match.homeScore || "—")}</div></div>
            <div class="score-vs"><span>${escapeHtml(match.matchType || "CRICKET DATA")}</span><strong>VS</strong><small>${escapeHtml(match.statusText || "")}</small></div>
            <div class="score-team score-team-away"><div class="score-team-label">${escapeHtml(match.awayTeam)}</div><div class="score-team-number">${escapeHtml(match.awayScore || "—")}</div></div>
          </div>
          <div class="scoreboard-footer"><span>Cricket Data${updatedAt ? ` · Updated ${escapeHtml(new Date(updatedAt).toLocaleString())}` : ""}</span>${state.feedStatus.stale ? '<strong class="stale-label">Stale data</strong>' : ""}</div>
        </section>
      `;
    }
    const inningsBreak = match.status === "BREAK";
    const targetRuns =
      summary && Number.parseInt(String(summary.score).split("/")[0], 10);
    const targetLine = Number.isFinite(targetRuns)
      ? `Target ${targetRuns + 1} · ${Math.max(0, targetRuns + 1 - match.runs)} needed from ${Math.max(0, 120 - match.legalBalls)} balls`
      : match.innings === 1
        ? inningsBreak
          ? "Innings break"
          : "First innings"
        : inningsBreak
          ? "Innings break"
          : "Target unavailable";
    const oppositionScore = summary ? summary.score : "—";
    const oppositionOvers = summary
      ? `${summary.overs} overs`
      : "No opponent innings score recorded";
    const connectionClass =
      state.connection === "connected"
        ? "is-connected"
        : state.connection === "error"
          ? "is-error"
          : "";
    const updated = match.updatedAt
      ? `Updated ${new Date(match.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`
      : "Waiting for recorded deliveries";
    return `
      <section class="scoreboard" aria-label="Live scoreboard">
        <div class="scoreboard-top"><span class="scoreboard-title">${escapeHtml(match.title || `${match.homeTeam} vs ${match.awayTeam}`)}</span><div class="scoreboard-meta"><span class="status-pill ${inningsBreak ? "is-break" : match.status === "LIVE" ? "is-live" : ""}">${escapeHtml(statusLabel(match.status))}</span><span class="connection-state ${connectionClass}" role="status" aria-live="polite">${escapeHtml(connectionLabel())}</span></div></div>
        <div class="scoreboard-content">
          <div class="score-team"><div class="score-team-label"><span class="score-crest" aria-hidden="true">${escapeHtml(String(match.battingTeam || "?").slice(0, 1))}</span><span>${escapeHtml(match.battingTeam)}</span></div><p class="score-team-role">Batting · innings ${match.innings}</p><div class="score-team-number">${match.runs}<span aria-hidden="true">/</span>${match.wickets}</div><p class="score-team-overs">${escapeHtml(match.overs)} overs</p></div>
          <div class="score-vs"><span>LIVE SCORE</span><strong>${Number(match.runRate || 0).toFixed(2)} RR</strong><small>${escapeHtml(targetLine)}</small></div>
          <div class="score-team score-team-away"><div class="score-team-label"><span>${escapeHtml(match.bowlingTeam)}</span><span class="score-crest" aria-hidden="true">${escapeHtml(String(match.bowlingTeam || "?").slice(0, 1))}</span></div><p class="score-team-role">${summary ? "First innings" : "Bowling · current innings"}</p><div class="score-team-number">${escapeHtml(oppositionScore)}</div><p class="score-team-overs">${escapeHtml(oppositionOvers)}</p></div>
        </div>
        <div class="scoreboard-footer"><span>${escapeHtml(updated)}</span><div class="scoreboard-stats"><span>Run rate <strong>${Number(match.runRate || 0).toFixed(2)}</strong></span><span>Innings <strong>${match.innings}</strong></span><span>Over <strong>${escapeHtml(match.overs)}</strong></span></div></div>
      </section>
    `;
  }

  function connectionLabel() {
    if (state.connection === "connected") return "Live updates";
    if (state.connection === "syncing") return "Resyncing";
    if (state.connection === "error") return "Connection unavailable";
    if (state.connection === "connecting") return "Connecting";
    return "Disconnected";
  }

  function renderTab(tab, match) {
    if (tab === "commentary") return renderCommentaryTab();
    if (tab === "scorecard") return renderScorecardTab(match);
    if (tab === "predictions") return renderPredictionsTab(match);
    if (tab === "chat") return renderChatTab();
    return renderOverviewTab(match);
  }

  function renderOverviewTab(match) {
    const inningsBalls = getInningsBalls(match, match.innings);
    const latest = inningsBalls[inningsBalls.length - 1];
    const topScorer = batterStats(inningsBalls).sort(
      (a, b) => b.runs - a.runs,
    )[0];
    return `
      <section class="surface-card" aria-labelledby="overview-title">
        <div class="surface-card-heading"><div><h2 id="overview-title">At a glance</h2><p>Facts from recorded deliveries, not estimates.</p></div></div>
        <div class="match-facts">
          <div class="fact-card"><span class="fact-label">Latest batter</span><span class="fact-value">${latest ? escapeHtml(latest.batter) : "No delivery yet"}</span></div>
          <div class="fact-card"><span class="fact-label">Latest bowler</span><span class="fact-value">${latest ? escapeHtml(latest.bowler) : "No delivery yet"}</span></div>
          <div class="fact-card"><span class="fact-label">Top scorer · innings ${match.innings}</span><span class="fact-value">${topScorer ? `${escapeHtml(topScorer.name)} · ${topScorer.runs}` : "No runs recorded"}</span></div>
          <div class="fact-card"><span class="fact-label">Legal balls</span><span class="fact-value">${escapeHtml(match.legalBalls)}</span></div>
        </div>
        <p class="scorecard-note">The feed records a batter and bowler per delivery; it does not identify the two batters currently at the crease.</p>
      </section>
      <section class="surface-card">
        <div class="surface-card-heading"><div><h2>Recent deliveries</h2><p>Newest first</p></div><a class="text-link" href="${matchPath(match.id, "commentary")}" data-nav>All commentary →</a></div>
        ${renderBallList(5)}
      </section>
      <section class="surface-card preview-card">
        <div class="surface-card-heading"><div><h2>Play along</h2><p>Prediction and fan chat use your Krikbuzz account.</p></div></div>
        <div class="preview-actions">
          <a class="secondary-button" href="${matchPath(match.id, "predictions")}" data-nav>Make a prediction</a>
          <a class="secondary-button" href="${matchPath(match.id, "chat")}" data-nav>Join the chat</a>
        </div>
        ${state.user ? "" : `<p class="muted-copy">You can browse match data without signing in. <a class="text-link" href="${accountHref(matchPath(match.id, "predictions"))}" data-nav>Sign in to participate</a>.</p>`}
      </section>
    `;
  }

  function accountHref(returnTo) {
    return `/account?returnTo=${encodeURIComponent(returnTo)}`;
  }

  function renderCommentaryTab() {
    return `
      <section class="surface-card">
        <div class="surface-card-heading"><div><h2>Ball-by-ball commentary</h2><p>Each row reflects a stored delivery event.</p></div><span class="section-label">${state.lastSeq} total deliveries</span></div>
        ${state.feedError ? `<div class="error-card" role="alert"><p>${escapeHtml(state.feedError)}</p></div>` : ""}
        ${renderBallList(100)}
      </section>
    `;
  }

  function renderBallList(limit) {
    const balls = state.balls.slice(-limit).reverse();
    if (!balls.length) {
      const text = state.matchLoading
        ? "Loading recorded deliveries…"
        : "No deliveries have been recorded for this match yet.";
      return `<div class="feed-empty">${escapeHtml(text)}</div>`;
    }
    return `<ol class="feed-list">${balls.map(renderBall).join("")}</ol>`;
  }

  function renderBall(ball) {
    const badge = ball.wicket
      ? "W"
      : ball.delivery === "wide"
        ? "Wd"
        : ball.delivery === "no-ball"
          ? "Nb"
          : ball.delivery === "bye"
            ? "B"
            : ball.delivery === "leg-bye"
              ? "Lb"
              : String(ball.totalRuns);
    const eventClass = ball.wicket
      ? "is-wicket"
      : ball.delivery === "wide" ||
          ball.delivery === "no-ball" ||
          ball.delivery === "bye" ||
          ball.delivery === "leg-bye"
        ? "is-extra"
        : ball.batRuns === 4 || ball.batRuns === 6
          ? "is-boundary"
          : "";
    const eventLabel = ball.wicket
      ? `Wicket · ${ball.wicket}`
      : ball.delivery === "wide"
        ? "Wide"
        : ball.delivery === "no-ball"
          ? "No-ball"
          : ball.delivery === "bye"
            ? "Bye"
            : ball.delivery === "leg-bye"
              ? "Leg-bye"
              : ball.batRuns === 6
                ? "Six"
                : ball.batRuns === 4
                  ? "Four"
                  : `${ball.totalRuns} run${ball.totalRuns === 1 ? "" : "s"}`;
    const detail = ball.wicket
      ? `${ball.batter} · ${ball.bowler}`
      : `${ball.batter} vs ${ball.bowler}`;
    return `
      <li class="delivery-row">
        <span class="delivery-badge ${eventClass}" aria-label="${escapeHtml(eventLabel)}">${escapeHtml(badge)}</span>
        <div class="delivery-copy"><strong>${escapeHtml(ball.commentary || eventLabel)}</strong><p>${escapeHtml(detail)} · ${escapeHtml(eventLabel)}</p><p class="delivery-time">${escapeHtml(formatTime(ball.timestamp))}</p></div>
        <span class="delivery-over">${escapeHtml(ball.over || `${ball.overNumber - 1}.${ball.ballInOver}`)}</span>
      </li>
    `;
  }

  function formatTime(value) {
    if (!value) return "Time not recorded";
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? "Time not recorded"
      : date.toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        });
  }

  function getInningsBalls(match, innings) {
    return state.balls.filter(
      (ball) => ball.cycle === match.cycle && ball.innings === innings,
    );
  }

  function getAvailableInnings(match) {
    const innings = new Set([match.innings]);
    for (const ball of state.balls) {
      if (ball.cycle === match.cycle) innings.add(ball.innings);
    }
    for (const summary of state.summaries) {
      if (summary.cycle === match.cycle) innings.add(summary.innings);
    }
    return [...innings].sort((a, b) => a - b);
  }

  function batterStats(balls) {
    const stats = new Map();
    for (const ball of balls) {
      const row = stats.get(ball.batter) || {
        name: ball.batter,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        dismissal: "",
      };
      row.runs += ball.batRuns;
      if (ball.delivery !== "wide") row.balls += 1;
      if (ball.batRuns === 4) row.fours += 1;
      if (ball.batRuns === 6) row.sixes += 1;
      if (ball.wicket) row.dismissal = ball.wicket;
      stats.set(ball.batter, row);
    }
    return [...stats.values()];
  }

  function bowlerStats(balls) {
    const stats = new Map();
    for (const ball of balls) {
      const row = stats.get(ball.bowler) || {
        name: ball.bowler,
        legalBalls: 0,
        runs: 0,
        wickets: 0,
      };
      if (ball.legal) row.legalBalls += 1;
      const byes = ball.delivery === "bye" || ball.delivery === "leg-bye";
      row.runs += byes ? ball.totalRuns - ball.extras : ball.totalRuns;
      if (ball.wicket && ball.wicket !== "run out") row.wickets += 1;
      stats.set(ball.bowler, row);
    }
    return [...stats.values()];
  }

  function oversText(legalBalls) {
    return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
  }

  function renderScorecardTab(match) {
    const inningsOptions = getAvailableInnings(match);
    const innings = inningsOptions.includes(state.scorecardInnings)
      ? state.scorecardInnings
      : match.innings;
    state.scorecardInnings = innings;
    const balls = getInningsBalls(match, innings);
    const batters = batterStats(balls);
    const bowlers = bowlerStats(balls);
    const extras = balls.reduce((total, ball) => total + ball.extras, 0);
    const total = balls.reduce((sum, ball) => sum + ball.totalRuns, 0);
    const wicketCount = balls.filter((ball) => Boolean(ball.wicket)).length;
    return `
      <section class="surface-card">
        <div class="surface-card-heading"><div><h2>Scorecard</h2><p>Compiled from recorded balls in match cycle ${match.cycle}.</p></div><div class="innings-picker" aria-label="Choose innings">${inningsOptions.map((option) => `<button class="innings-choice" type="button" aria-pressed="${option === innings}" data-innings="${option}">Innings ${option}</button>`).join("")}</div></div>
        ${
          balls.length
            ? `
          <p class="scorecard-note"><strong>${escapeHtml(match.innings === innings ? match.battingTeam : innings === 1 ? match.homeTeam : match.awayTeam)}</strong> · ${total}/${wicketCount} · ${oversText(balls.filter((ball) => ball.legal).length)} overs · ${extras} extras</p>
          <h3>Batting</h3>
          <div class="table-wrap"><table class="score-table"><caption class="sr-only">Batting figures from stored deliveries</caption><thead><tr><th scope="col">Batter</th><th scope="col">Dismissal</th><th scope="col">R</th><th scope="col">B</th><th scope="col">4s</th><th scope="col">6s</th><th scope="col">SR</th></tr></thead><tbody>${batters.map((row) => `<tr><td>${escapeHtml(row.name)}</td><td>${escapeHtml(row.dismissal || "—")}</td><td>${row.runs}</td><td>${row.balls}</td><td>${row.fours}</td><td>${row.sixes}</td><td>${row.balls ? ((row.runs * 100) / row.balls).toFixed(1) : "0.0"}</td></tr>`).join("")}<tr><td colspan="2">Extras</td><td>${extras}</td><td colspan="4"></td></tr><tr><td colspan="2">Total</td><td>${total}/${wicketCount}</td><td colspan="4">${oversText(balls.filter((ball) => ball.legal).length)} overs</td></tr></tbody></table></div>
          <h3 class="table-section-title">Bowling</h3>
          <div class="table-wrap"><table class="score-table"><caption class="sr-only">Bowling figures derived from stored deliveries</caption><thead><tr><th scope="col">Bowler</th><th scope="col">O</th><th scope="col">R</th><th scope="col">W</th><th scope="col">Econ</th></tr></thead><tbody>${bowlers.map((row) => `<tr><td>${escapeHtml(row.name)}</td><td>${oversText(row.legalBalls)}</td><td>${row.runs}</td><td>${row.wickets}</td><td>${row.legalBalls ? ((row.runs * 6) / row.legalBalls).toFixed(2) : "0.00"}</td></tr>`).join("")}</tbody></table></div>
          <p class="scorecard-note">Figures are derived from events available in the match feed. The backend does not provide official squad lists or dismissal descriptions beyond each recorded wicket label.</p>
        `
            : '<div class="feed-empty">No recorded deliveries are available for this innings yet.</div>'
        }
      </section>
    `;
  }

  function expectedPredictionOver(match) {
    const expected = Math.floor(match.legalBalls / 6) + 1;
    const started = state.balls.some(
      (ball) =>
        ball.cycle === match.cycle &&
        ball.innings === match.innings &&
        ball.overNumber === expected,
    );
    return started ? expected + 1 : expected;
  }

  function renderPredictionsTab(match) {
    const over = expectedPredictionOver(match);
    const isLive = match.status === "LIVE";
    const message = state.predictionMessage;
    return `
      <section class="surface-card">
        <div class="surface-card-heading"><div><h2>Over predictor</h2><p>Pick the total runs for the next open over.</p></div><span class="status-pill ${isLive ? "is-live" : "is-break"}">${isLive ? `Over ${over}` : "Paused"}</span></div>
        ${
          !state.user
            ? renderSignInPrompt(
                matchPath(match.id, "predictions"),
                "Sign in to submit a prediction. The server enforces one entry per fan per over.",
              )
            : `
          <form id="prediction-form" class="feature-form">
            <fieldset class="prediction-options" ${!isLive || state.predictionPending ? "disabled" : ""}>
              <legend class="sr-only">Choose the runs bucket for over ${over}</legend>
              <label class="prediction-choice"><input type="radio" name="bucket" value="0-5" data-preserve="prediction-bucket" ${state.selectedBucket === "0-5" ? "checked" : ""}><span>0–5 runs</span></label>
              <label class="prediction-choice"><input type="radio" name="bucket" value="6-10" data-preserve="prediction-bucket" ${state.selectedBucket === "6-10" ? "checked" : ""}><span>6–10 runs</span></label>
              <label class="prediction-choice"><input type="radio" name="bucket" value="11+" data-preserve="prediction-bucket" ${state.selectedBucket === "11+" ? "checked" : ""}><span>11+ runs</span></label>
            </fieldset>
            <button class="primary-button button-full" type="submit" ${!isLive || state.predictionPending ? "disabled" : ""}>${state.predictionPending ? "Saving prediction…" : `Lock prediction for over ${over}`}</button>
            ${renderMessage(message)}
          </form>
        `
        }
        ${!isLive ? '<p class="form-message">Predictions are paused while the match is between innings.</p>' : ""}
      </section>
      <section class="surface-card">
        <div class="surface-card-heading"><div><h2>Prediction leaderboard</h2><p>Points recorded by the match server.</p></div></div>
        ${renderLeaderboard()}
      </section>
    `;
  }

  function renderSignInPrompt(returnTo, text) {
    return `<div class="empty-state-card"><div><strong>Account required</strong><p class="empty-state-copy">${escapeHtml(text)}</p><div class="inline-actions"><a class="primary-button" href="${accountHref(returnTo)}" data-nav>Sign in or create account</a></div></div></div>`;
  }

  function renderLeaderboard(limit = 10) {
    if (state.leaderboardError)
      return `<div class="error-card" role="alert"><p>${escapeHtml(state.leaderboardError)}</p></div>`;
    if (!state.leaderboard.length)
      return '<div class="feed-empty">No predictions have been recorded yet.</div>';
    return `<ol class="leaderboard">${state.leaderboard
      .slice(0, limit)
      .map(
        (row, index) =>
          `<li class="leaderboard-row"><span><strong>${index + 1}. ${escapeHtml(row.name)}</strong></span><span class="leaderboard-points">${row.points} pts · ${row.predictions} picks</span></li>`,
      )
      .join("")}</ol>`;
  }

  function renderChatTab() {
    const chat = state.chat;
    return `
      <section class="surface-card">
        <div class="surface-card-heading"><div><h2>Fan chat</h2><p>Respectful matchday conversation. Messages are moderated by the server.</p></div><span class="section-label">${chat.length} loaded</span></div>
        <div class="chat-messages" id="chat-messages" aria-live="polite" aria-relevant="additions text" data-scroll="chat">
          ${chat.length ? chat.map(renderChatMessage).join("") : `<div class="feed-empty">${state.connection === "connected" ? "No chat messages have been recorded yet." : "Connecting to load recent match chat…"}</div>`}
        </div>
        ${
          !state.user
            ? renderSignInPrompt(
                matchPath(state.match.id, "chat"),
                "Sign in to send messages. You can still read chat while connected.",
              )
            : `
          <form id="chat-form" class="feature-form">
            <label class="form-label" for="chat-input">Your message</label>
            <input id="chat-input" class="text-input" name="text" type="text" maxlength="500" required autocomplete="off" placeholder="Share the moment with other fans…" data-preserve="chat-draft">
            <button class="primary-button" type="submit" ${state.chatPending ? "disabled" : ""}>${state.chatPending ? "Sending…" : "Send message"}</button>
            ${renderMessage(state.chatMessage)}
          </form>
        `
        }
      </section>
    `;
  }

  function renderChatMessage(message) {
    const name = String(message.name || "Fan");
    return `
      <article class="chat-message">
        <span class="chat-avatar" aria-hidden="true">${escapeHtml(name.slice(0, 1).toUpperCase())}</span>
        <div class="chat-message-copy"><span class="chat-name">${escapeHtml(name)}</span><p>${escapeHtml(message.text)}</p></div>
        <time class="chat-time" datetime="${escapeHtml(message.timestamp)}">${escapeHtml(formatTime(message.timestamp))}</time>
      </article>
    `;
  }

  function renderSidebar(tab, match, summary) {
    const latest = state.balls[state.balls.length - 1];
    const topScorer = batterStats(getInningsBalls(match, match.innings)).sort(
      (a, b) => b.runs - a.runs,
    )[0];
    return `
      <section class="surface-card">
        <div class="surface-card-heading"><div><h3>Match pulse</h3><p>Latest facts in the feed</p></div></div>
        <div class="match-facts">
          <div class="fact-card"><span class="fact-label">Top scorer</span><span class="fact-value">${topScorer ? `${escapeHtml(topScorer.name)} · ${topScorer.runs}` : "Not recorded"}</span></div>
          <div class="fact-card"><span class="fact-label">Last bowler</span><span class="fact-value">${latest ? escapeHtml(latest.bowler) : "Not recorded"}</span></div>
        </div>
        <p class="scorecard-note">Player-on-crease positions are not included in the server data.</p>
      </section>
      ${tab !== "predictions" ? `<section class="surface-card"><div class="surface-card-heading"><div><h3>Leaderboard</h3><p>Scores from submitted predictions</p></div><a class="text-link" href="${matchPath(match.id, "predictions")}" data-nav>View all</a></div>${renderLeaderboard(5)}</section>` : ""}
      ${summary ? renderSummary(summary) : ""}
      ${renderAskPanel()}
      ${state.user && state.user.role === "admin" ? renderAdminPanel() : ""}
      ${tab !== "chat" ? renderChatPreview(match) : ""}
    `;
  }

  function renderSummary(summary) {
    return `
      <section class="surface-card summary-panel">
        <div class="surface-card-heading"><div><h3>Innings summary</h3><p>${escapeHtml(summary.team)} · ${escapeHtml(summary.score)} in ${escapeHtml(summary.overs)} overs</p></div></div>
        <p class="summary-copy">${escapeHtml(summary.summary)}</p>
        <ol class="summary-list">${(Array.isArray(summary.highlights) ? summary.highlights : []).map((highlight) => `<li>${escapeHtml(highlight)}</li>`).join("")}</ol>
      </section>
    `;
  }

  function renderAskPanel() {
    const message = state.askMessage;
    return `
      <section class="surface-card">
        <div class="surface-card-heading"><div><h3>Ask the match</h3><p>Answers use stored match data.</p></div></div>
        <form id="ask-form" class="feature-form">
          <label class="form-label" for="ask-input">Ask a match question</label>
          <input id="ask-input" class="text-input" name="question" type="text" maxlength="500" required autocomplete="off" placeholder="Who is the top scorer?" data-preserve="ask-question">
          <button class="secondary-button" type="submit" ${state.askPending ? "disabled" : ""}>${state.askPending ? "Checking data…" : "Ask"}</button>
          ${message ? `<p class="ask-answer ${message.kind === "error" ? "is-error" : ""}" role="status" aria-live="polite">${escapeHtml(message.text)}</p>` : ""}
        </form>
      </section>
    `;
  }

  function renderAdminPanel() {
    return `
      <section class="admin-box" aria-labelledby="admin-tools-title">
        <h3 id="admin-tools-title">Admin action</h3>
        <p>This server supports manually simulating one delivery. The endpoint also checks your admin role.</p>
        <button class="secondary-button" type="button" data-action="simulate" ${state.adminPending || state.match.status !== "LIVE" ? "disabled" : ""}>${state.adminPending ? "Recording…" : "Simulate one delivery"}</button>
        ${renderMessage(state.adminMessage)}
      </section>
    `;
  }

  function renderChatPreview(match) {
    const messages = state.chat.slice(-3).reverse();
    return `
      <section class="surface-card">
        <div class="surface-card-heading"><div><h3>From the stands</h3><p>Recent match chat</p></div><a class="text-link" href="${matchPath(match.id, "chat")}" data-nav>Open chat</a></div>
        ${
          messages.length
            ? `<div class="compact-chat">${messages.map((message) => `<div class="delivery-row"><div><span class="chat-name">${escapeHtml(message.name)}</span><p class="chat-text">${escapeHtml(message.text)}</p></div><time class="chat-time">${escapeHtml(formatTime(message.timestamp))}</time></div>`).join("")}</div>`
            : `<div class="feed-empty">${state.connection === "connected" ? "No chat messages recorded yet." : "Match chat appears when the live connection is ready."}</div>`
        }
      </section>
    `;
  }

  function renderMessage(message) {
    if (!message) return '<p class="form-message" aria-live="polite"></p>';
    return `<p class="form-message ${message.kind === "error" ? "is-error" : message.kind === "pending" ? "is-pending" : ""}" role="status" aria-live="polite">${escapeHtml(message.text)}</p>`;
  }

  function renderAccountPage() {
    return `
      <section class="page-intro"><div><p class="eyebrow">YOUR KRIKBUZZ ACCOUNT</p><h1>Make matchday yours.</h1><p class="page-subtitle">Your account is used for predictions and fan chat.</p></div></section>
      <div class="auth-layout">
        <section class="auth-intro"><p class="eyebrow">FAN ZONE</p><h2>Bring your voice to the game.</h2><p>Sign in to join chat and lock predictions. Match data remains available to everyone.</p></section>
        <section class="auth-card" aria-labelledby="account-form-title">
          ${
            state.user
              ? `
            <h2 id="account-form-title">Account details</h2><p>You are signed in to Krikbuzz Live.</p>
            <div class="account-details"><span class="role-chip">${escapeHtml(state.user.role || "fan")}</span><p>Name<br><strong>${escapeHtml(state.user.name)}</strong></p><p>Email<br><strong>${escapeHtml(state.user.email || "")}</strong></p></div>
            <div class="inline-actions"><button class="secondary-button" type="button" data-action="signout">Sign out</button><a class="primary-button" href="/" data-nav>Browse matches</a></div>
          `
              : `
            <h2 id="account-form-title">${state.authMode === "signup" ? "Create your fan account" : "Welcome back"}</h2><p>${state.authMode === "signup" ? "Create an account to participate in matchday." : "Sign in to predictions and fan chat."}</p>
            <div class="auth-tabs" role="tablist" aria-label="Account options">
              <button id="auth-tab-login" class="auth-tab" type="button" role="tab" aria-controls="auth-form" aria-selected="${state.authMode === "login"}" data-auth-mode="login">Sign in</button>
              <button id="auth-tab-signup" class="auth-tab" type="button" role="tab" aria-controls="auth-form" aria-selected="${state.authMode === "signup"}" data-auth-mode="signup">Create account</button>
            </div>
            <form id="auth-form" class="feature-form" role="tabpanel" aria-labelledby="auth-tab-${state.authMode}" tabindex="0">
              ${state.authMode === "signup" ? '<label class="form-label" for="auth-name">Name<input id="auth-name" class="text-input" name="name" type="text" minlength="1" maxlength="60" autocomplete="name" required data-preserve="auth-name"></label>' : ""}
              <label class="form-label" for="auth-email">Email<input id="auth-email" class="text-input" name="email" type="email" autocomplete="email" required data-preserve="auth-email"></label>
              <label class="form-label" for="auth-password">Password<input id="auth-password" class="text-input" name="password" type="password" minlength="8" maxlength="128" autocomplete="${state.authMode === "signup" ? "new-password" : "current-password"}" required data-preserve="auth-password"></label>
              <button class="primary-button button-full" type="submit" ${state.authPending ? "disabled" : ""}>${state.authPending ? "Please wait…" : state.authMode === "signup" ? "Create fan account" : "Sign in"}</button>
              ${renderMessage(state.authMessage)}
            </form>
            <p class="scorecard-note">Admin accounts are provisioned with the server's bootstrap process; public registration creates fan accounts.</p>
          `
          }
        </section>
      </div>
    `;
  }

  function renderNotFoundPage() {
    return `<section class="not-found"><p class="eyebrow">NOT FOUND</p><h2>This page is not available.</h2><p>Choose an available match or return to the match list.</p><a class="primary-button" href="/" data-nav>Go to matches</a></section>`;
  }

  function navigate(url, replace = false) {
    const destination = new URL(url, window.location.origin);
    if (destination.origin !== window.location.origin) return;
    if (replace)
      window.history.replaceState(
        {},
        "",
        `${destination.pathname}${destination.search}${destination.hash}`,
      );
    else
      window.history.pushState(
        {},
        "",
        `${destination.pathname}${destination.search}${destination.hash}`,
      );
    routeChanged();
  }

  function closeSocket() {
    state.socketEpoch += 1;
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
    if (state.socket) {
      const socket = state.socket;
      state.socket = null;
      socket.close(1000, "Leaving match centre.");
    }
    state.connection = "disconnected";
  }

  function routeChanged() {
    const previous = state.route || parseRoute();
    const next = parseRoute();
    const leavingMatch =
      previous.page === "match" &&
      (next.page !== "match" || previous.id !== next.id);
    if (leavingMatch || next.page !== "match") closeSocket();
    state.route = next;
    render();
    if (next.page === "matches") {
      if (
        !state.matchesLoaded ||
        previous.page !== "matches" ||
        state.matchesStale
      )
        refreshMatches();
    } else if (next.page === "match") {
      if (
        state.activeMatchId !== next.id ||
        (!state.match && !state.matchLoading)
      ) {
        openMatch(next.id, false);
      } else if (state.match && !state.socket && !state.matchLoading) {
        openMatch(next.id, true);
      }
    }
  }

  let matchesRequest = null;
  async function refreshMatches() {
    if (matchesRequest) return matchesRequest;
    state.matchesLoading = true;
    state.matchesError = "";
    render();
    matchesRequest = (async () => {
      try {
        const result = await api("/api/matches");
        state.matches = Array.isArray(result.matches) ? result.matches : [];
        state.feedStatus =
          result.feed && typeof result.feed === "object"
            ? result.feed
            : state.feedStatus;
        state.matchesLoaded = true;
        state.matchesStale = false;
      } catch (error) {
        state.matchesError = error.message;
      } finally {
        state.matchesLoading = false;
        matchesRequest = null;
        render();
      }
    })();
    return matchesRequest;
  }

  async function submitCreateMatch(form) {
    if (!state.user || state.user.role !== "admin" || state.createMatchPending)
      return;
    const data = new FormData(form);
    const startTimeValue = data.get("startTime");
    const startTime =
      typeof startTimeValue === "string" ? new Date(startTimeValue) : null;
    if (!startTime || !Number.isFinite(startTime.getTime())) {
      state.createMatchMessage = {
        kind: "error",
        text: "Enter a valid match start time.",
      };
      render();
      return;
    }

    state.createMatchPending = true;
    state.createMatchMessage = { kind: "pending", text: "Creating match…" };
    render();
    try {
      const result = await api("/api/matches", {
        method: "POST",
        body: JSON.stringify({
          homeTeam: data.get("homeTeam"),
          awayTeam: data.get("awayTeam"),
          title: data.get("title"),
          format: data.get("format"),
          startTime: startTime.toISOString(),
          status: data.get("status"),
        }),
      });
      state.createMatchMessage = {
        kind: "success",
        text: `${result.match.title} created and added to the match centre.`,
      };
      state.matchesStale = true;
      await refreshMatches();
    } catch (error) {
      state.createMatchMessage = { kind: "error", text: error.message };
    } finally {
      state.createMatchPending = false;
      render();
    }
  }

  let matchRequestId = 0;
  async function openMatch(id, reconnect) {
    const requestId = ++matchRequestId;
    const priorSeq = state.lastSeq;
    state.activeMatchId = id;
    state.matchLoading = !reconnect;
    state.matchError = "";
    state.feedError = "";
    if (!reconnect) {
      state.match = null;
      state.balls = [];
      state.ballSeqs.clear();
      state.lastSeq = 0;
      state.scoreSeq = 0;
      state.summaries = [];
      state.leaderboard = [];
      state.leaderboardError = "";
      state.chat = [];
      state.chatIds.clear();
      state.scorecardInnings = null;
      state.predictionMessage = null;
      state.chatMessage = null;
      state.adminMessage = null;
    } else {
      state.connection = "syncing";
    }
    render();
    try {
      if (!state.matchesLoaded) await refreshMatches();
      if (requestId !== matchRequestId || !isCurrentMatchRoute(id)) return;
      const result = await api("/api/matches");
      state.matches =
        result && Array.isArray(result.matches)
          ? result.matches
          : state.matches;
      if (result && result.feed && typeof result.feed === "object")
        state.feedStatus = result.feed;
      const match = state.matches.find((item) => item.id === id);
      if (!match) {
        state.match = null;
        state.matchError =
          "This match is not currently available from the match API.";
        state.matchLoading = false;
        state.connection = "disconnected";
        render();
        return;
      }
      const feedResponse = await api(
        `/api/matches/${encodeURIComponent(id)}/balls?since=${reconnect ? priorSeq : 0}`,
      );
      if (requestId !== matchRequestId || !isCurrentMatchRoute(id)) return;
      if (!reconnect) {
        state.balls = [];
        state.ballSeqs.clear();
      }
      const highWater = Number.isSafeInteger(match.lastSeq) ? match.lastSeq : 0;
      for (const ball of feedResponse.balls) {
        if (ball.seq <= highWater) rememberBall(ball);
      }
      state.match = match;
      state.scoreSeq = highWater;
      state.feedError = "";
      const socketSince = state.scoreSeq;
      await refreshMatchPanels(id, requestId);
      if (requestId !== matchRequestId || !isCurrentMatchRoute(id)) return;
      state.matchLoading = false;
      state.matchesStale = false;
      render();
      connectSocket(id, socketSince);
    } catch (error) {
      if (requestId !== matchRequestId) return;
      state.matchError = error.message;
      state.matchLoading = false;
      state.connection = "error";
      render();
      if (reconnect && isCurrentMatchRoute(id)) scheduleReconnect(id);
    }
  }

  function isCurrentMatchRoute(id) {
    const route = parseRoute();
    return route.page === "match" && route.id === id;
  }

  async function refreshMatchPanels(id, requestId) {
    const responses = await Promise.allSettled([
      api(`/api/matches/${encodeURIComponent(id)}/leaderboard`),
      api(`/api/matches/${encodeURIComponent(id)}/summaries`),
    ]);
    if (requestId !== matchRequestId) return;
    if (responses[0].status === "fulfilled") {
      state.leaderboard = Array.isArray(responses[0].value.leaderboard)
        ? responses[0].value.leaderboard
        : [];
      state.leaderboardError = "";
    } else {
      state.leaderboard = [];
      state.leaderboardError = responses[0].reason.message;
    }
    if (responses[1].status === "fulfilled") {
      state.summaries = Array.isArray(responses[1].value.summaries)
        ? responses[1].value.summaries
        : [];
    }
  }

  function rememberBall(ball) {
    if (!Number.isSafeInteger(ball.seq) || state.ballSeqs.has(ball.seq))
      return false;
    state.ballSeqs.add(ball.seq);
    state.balls.push(ball);
    state.balls.sort((a, b) => a.seq - b.seq);
    state.lastSeq = Math.max(state.lastSeq, ball.seq);
    while (state.balls.length > 1000) {
      const removed = state.balls.shift();
      state.ballSeqs.delete(removed.seq);
    }
    return true;
  }

  function connectSocket(id, since) {
    closeSocket();
    const epoch = ++state.socketEpoch;
    const scheme = window.location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(
      `${scheme}//${window.location.host}/ws?matchId=${encodeURIComponent(id)}&since=${since}`,
    );
    state.socket = socket;
    state.connection = "connecting";
    render();
    socket.addEventListener("open", () => {
      if (epoch !== state.socketEpoch) return;
      state.reconnectDelay = 500;
      state.connection = "connected";
      render();
    });
    socket.addEventListener("message", (event) => {
      if (epoch !== state.socketEpoch) return;
      try {
        handleLiveMessage(JSON.parse(event.data));
      } catch (error) {
        console.error("Could not process live match event:", error);
      }
    });
    socket.addEventListener("close", () => {
      if (epoch !== state.socketEpoch) return;
      state.socket = null;
      state.connection = "disconnected";
      render();
      scheduleReconnect(id);
    });
    socket.addEventListener("error", () => {
      if (epoch === state.socketEpoch) {
        state.connection = "error";
        render();
      }
    });
  }

  function scheduleReconnect(id) {
    if (state.reconnectTimer || !isCurrentMatchRoute(id)) return;
    const delay = state.reconnectDelay;
    state.reconnectDelay = Math.min(
      Math.round(state.reconnectDelay * 1.8),
      10_000,
    );
    state.connection = "syncing";
    render();
    state.reconnectTimer = window.setTimeout(() => {
      state.reconnectTimer = null;
      if (isCurrentMatchRoute(id)) openMatch(id, true);
    }, delay);
  }

  function updateListMatch(match) {
    state.matches = state.matches.map((item) =>
      item.id === match.id ? match : item,
    );
    state.matchesStale = true;
  }

  function handleLiveMessage(message) {
    if (message.type === "feed-status" && message.feed) {
      state.feedStatus = message.feed;
      if (
        state.match &&
        state.match.provider &&
        state.feedStatus.lastUpdatedAt
      ) {
        state.match.updatedAt = state.feedStatus.lastUpdatedAt;
        updateListMatch(state.match);
      }
      render();
      return;
    }
    if (message.type === "ball" && Number.isSafeInteger(message.seq)) {
      const added = rememberBall(message);
      let scoreUpdated = false;
      if (state.match && message.seq > state.scoreSeq) {
        if (message.seq !== state.scoreSeq + 1) {
          openMatch(state.match.id, true);
          return;
        }
        if (
          message.cycle === state.match.cycle &&
          message.innings === state.match.innings
        ) {
          state.match.runs += message.totalRuns;
          state.match.wickets += message.wicket ? 1 : 0;
          state.match.legalBalls += message.legal ? 1 : 0;
          state.match.overs = oversText(state.match.legalBalls);
          state.match.runRate = state.match.legalBalls
            ? Number(
                ((state.match.runs * 6) / state.match.legalBalls).toFixed(2),
              )
            : 0;
          state.match.updatedAt = message.timestamp;
          state.match.lastSeq = message.seq;
          state.scoreSeq = message.seq;
          scoreUpdated = true;
          updateListMatch(state.match);
        } else {
          openMatch(state.match.id, true);
          return;
        }
      }
      if (added || scoreUpdated) {
        render();
        if (
          state.match &&
          (message.wicket ||
            (message.legal && state.match.legalBalls % 6 === 0))
        )
          refreshLeaderboard();
      }
      return;
    }
    if (message.type === "commentary" && Number.isSafeInteger(message.seq)) {
      const ball = state.balls.find((item) => item.seq === message.seq);
      if (ball) {
        ball.commentary = message.commentary;
        render();
      }
      return;
    }
    if (message.type === "score" && message.match) {
      state.match = message.match;
      state.scoreSeq = Number.isSafeInteger(message.match.lastSeq)
        ? message.match.lastSeq
        : state.scoreSeq;
      updateListMatch(message.match);
      render();
      refreshMatchPanels(message.match.id, matchRequestId).then(render);
      return;
    }
    if (message.type === "summary" && message.summary) {
      const index = state.summaries.findIndex(
        (summary) =>
          summary.cycle === message.summary.cycle &&
          summary.innings === message.summary.innings,
      );
      if (index < 0) state.summaries.push(message.summary);
      else state.summaries[index] = message.summary;
      render();
      return;
    }
    if (message.type === "chat" && message.message) {
      addChatMessage(message.message);
      render();
    }
  }

  function addChatMessage(message) {
    if (!message || !message.id || state.chatIds.has(message.id)) return;
    state.chatIds.add(message.id);
    state.chat.push(message);
    while (state.chat.length > 100) {
      const removed = state.chat.shift();
      state.chatIds.delete(removed.id);
    }
  }

  async function refreshLeaderboard() {
    if (!state.match) return;
    try {
      const result = await api(
        `/api/matches/${encodeURIComponent(state.match.id)}/leaderboard`,
      );
      state.leaderboard = Array.isArray(result.leaderboard)
        ? result.leaderboard
        : [];
      state.leaderboardError = "";
    } catch (error) {
      state.leaderboardError = error.message;
    }
    render();
  }

  function clearAuthentication() {
    state.token = null;
    state.user = null;
    localStorage.removeItem("krikbuzz-token");
    localStorage.removeItem("krikbuzz-user");
  }

  async function api(path, options = {}) {
    const headers = {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    let response;
    try {
      response = await fetch(path, { ...options, headers });
    } catch {
      throw new Error(
        "Could not reach Krikbuzz Live. Check your connection and try again.",
      );
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error("The server returned an unreadable response.");
    }
    if (!response.ok) {
      if (
        response.status === 401 &&
        state.token &&
        !path.startsWith("/api/auth/")
      ) {
        clearAuthentication();
        render();
      }
      throw new Error(payload.error || `Request failed (${response.status}).`);
    }
    return payload;
  }

  function renderAccount(returnTo) {
    const safeReturn =
      returnTo && returnTo.startsWith("/") && !returnTo.startsWith("//")
        ? returnTo
        : "/";
    state.authPending = true;
    state.authMessage = {
      kind: "pending",
      text:
        state.authMode === "signup" ? "Creating your account…" : "Signing in…",
    };
    render();
    return (async () => {
      const form = $("#auth-form");
      const data = new FormData(form);
      const body = {
        email: data.get("email"),
        password: data.get("password"),
        ...(state.authMode === "signup" ? { name: data.get("name") } : {}),
      };
      try {
        const endpoint =
          state.authMode === "signup" ? "/api/auth/signup" : "/api/auth/login";
        const result = await api(endpoint, {
          method: "POST",
          body: JSON.stringify(body),
        });
        state.token = result.token;
        state.user = result.user;
        localStorage.setItem("krikbuzz-token", state.token);
        localStorage.setItem("krikbuzz-user", JSON.stringify(state.user));
        state.authMessage = {
          kind: "success",
          text: `Welcome, ${state.user.name}.`,
        };
        state.authPending = false;
        navigate(safeReturn);
      } catch (error) {
        state.authMessage = { kind: "error", text: error.message };
        state.authPending = false;
        render();
      }
    })();
  }

  async function submitPrediction(form) {
    if (!state.match || !state.user || state.predictionPending) return;
    const selected = new FormData(form).get("bucket");
    if (!["0-5", "6-10", "11+"].includes(selected)) {
      state.predictionMessage = {
        kind: "error",
        text: "Choose a runs bucket before submitting.",
      };
      render();
      return;
    }
    state.selectedBucket = selected;
    state.predictionPending = true;
    state.predictionMessage = {
      kind: "pending",
      text: "Saving your prediction…",
    };
    render();
    try {
      const result = await api(
        `/api/matches/${encodeURIComponent(state.match.id)}/predictions`,
        {
          method: "POST",
          body: JSON.stringify({
            innings: state.match.innings,
            over: expectedPredictionOver(state.match),
            bucket: selected,
          }),
        },
      );
      state.predictionMessage = {
        kind: "success",
        text: `Prediction saved for over ${result.prediction.over}.`,
      };
      await refreshLeaderboard();
    } catch (error) {
      state.predictionMessage = { kind: "error", text: error.message };
    } finally {
      state.predictionPending = false;
      render();
    }
  }

  async function submitChat(form) {
    if (!state.match || !state.user || state.chatPending) return;
    const input = $("#chat-input", form);
    const text = input.value.trim();
    if (!text) {
      state.chatMessage = {
        kind: "error",
        text: "Enter a message before sending.",
      };
      render();
      return;
    }
    state.chatPending = true;
    state.chatMessage = { kind: "pending", text: "Sending message…" };
    render();
    try {
      const result = await api(
        `/api/matches/${encodeURIComponent(state.match.id)}/chat`,
        {
          method: "POST",
          body: JSON.stringify({ text }),
        },
      );
      input.value = "";
      const currentInput = $("#chat-input", app);
      if (currentInput) currentInput.value = "";
      addChatMessage(result.message);
      state.chatMessage = { kind: "success", text: "Message sent." };
    } catch (error) {
      state.chatMessage = { kind: "error", text: error.message };
    } finally {
      state.chatPending = false;
      render();
    }
  }

  async function submitAsk(form) {
    if (!state.match || state.askPending) return;
    const question = new FormData(form).get("question");
    if (typeof question !== "string" || !question.trim()) {
      state.askMessage = {
        kind: "error",
        text: "Enter a question about this match.",
      };
      render();
      return;
    }
    state.askPending = true;
    state.askMessage = { kind: "pending", text: "Checking stored match data…" };
    render();
    try {
      const result = await api(
        `/api/matches/${encodeURIComponent(state.match.id)}/ask`,
        {
          method: "POST",
          body: JSON.stringify({ question }),
        },
      );
      state.askMessage = { kind: "success", text: result.answer };
    } catch (error) {
      state.askMessage = { kind: "error", text: error.message };
    } finally {
      state.askPending = false;
      render();
    }
  }

  async function simulateDelivery() {
    if (!state.match || state.adminPending) return;
    if (
      !window.confirm(
        "This will add and persist one simulated delivery. Continue?",
      )
    )
      return;
    state.adminPending = true;
    state.adminMessage = { kind: "pending", text: "Recording delivery…" };
    render();
    try {
      const result = await api(
        `/api/matches/${encodeURIComponent(state.match.id)}/simulate`,
        {
          method: "POST",
          body: JSON.stringify({}),
        },
      );
      handleLiveMessage({ type: "ball", ...result.ball });
      state.adminMessage = { kind: "success", text: "Delivery recorded." };
    } catch (error) {
      state.adminMessage = { kind: "error", text: error.message };
    } finally {
      state.adminPending = false;
      render();
    }
  }

  function signOut() {
    clearAuthentication();
    state.authMode = "login";
    state.authMessage = null;
    state.predictionMessage = null;
    state.chatMessage = null;
    render();
  }

  function handleClick(event) {
    const anchor = event.target.closest("a[data-nav]");
    if (
      anchor &&
      !event.defaultPrevented &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      event.button === 0
    ) {
      const destination = new URL(anchor.href, window.location.origin);
      if (destination.origin === window.location.origin) {
        event.preventDefault();
        navigate(
          `${destination.pathname}${destination.search}${destination.hash}`,
        );
        return;
      }
    }
    const authTab = event.target.closest("[data-auth-mode]");
    if (authTab) {
      state.authMode = authTab.dataset.authMode;
      state.authMessage = null;
      render();
      return;
    }
    const tab = event.target.closest("[data-tab]");
    if (tab && state.route && state.route.page === "match") {
      navigate(matchPath(state.route.id, tab.dataset.tab));
      return;
    }
    const innings = event.target.closest("[data-innings]");
    if (innings) {
      state.scorecardInnings = Number(innings.dataset.innings);
      render();
      return;
    }
    const action = event.target.closest("[data-action]");
    if (!action) return;
    if (action.dataset.action === "retry-matches") {
      state.matchesLoaded = false;
      refreshMatches();
    } else if (action.dataset.action === "toggle-create-match") {
      state.createMatchOpen = !state.createMatchOpen;
      state.createMatchMessage = null;
      render();
    } else if (
      action.dataset.action === "retry-match" &&
      state.route.page === "match"
    ) {
      openMatch(state.route.id, false);
    } else if (action.dataset.action === "simulate") {
      simulateDelivery();
    } else if (action.dataset.action === "signout") {
      signOut();
    }
  }

  document.addEventListener("click", handleClick);
  app.addEventListener("submit", (event) => {
    event.preventDefault();
    if (event.target.id === "auth-form") {
      const returnTo = new URLSearchParams(window.location.search).get(
        "returnTo",
      );
      renderAccount(returnTo);
    } else if (event.target.id === "create-match-form") {
      submitCreateMatch(event.target);
    } else if (event.target.id === "prediction-form") {
      submitPrediction(event.target);
    } else if (event.target.id === "chat-form") {
      submitChat(event.target);
    } else if (event.target.id === "ask-form") {
      submitAsk(event.target);
    }
  });
  app.addEventListener("change", (event) => {
    if (event.target.name === "bucket")
      state.selectedBucket = event.target.value;
  });
  app.addEventListener("keydown", (event) => {
    const current = event.target.closest("[data-tab]");
    if (
      !current ||
      !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
    )
      return;
    const buttons = $$("[data-tab]", app);
    const index = buttons.indexOf(current);
    const nextIndex =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) %
            buttons.length;
    event.preventDefault();
    buttons[nextIndex].focus();
    navigate(matchPath(state.route.id, buttons[nextIndex].dataset.tab));
  });
  document.getElementById("signout-button").addEventListener("click", signOut);
  window.addEventListener("popstate", routeChanged);
  window.setInterval(() => {
    if (state.route && state.route.page === "matches") refreshMatches();
  }, 60_000);

  render();
  routeChanged();
})();

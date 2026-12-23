(() => {
  "use strict";

  const state = {
    match: null,
    lastSeq: 0,
    scoreSeq: 0,
    token: localStorage.getItem("krikbuzz-token"),
    user: readStoredUser(),
    socket: null,
    reconnectTimer: null,
    reconnectDelay: 500,
    balls: [],
    ballSeqs: new Set(),
    chatIds: new Set(),
    authMode: "login",
  };

  const el = (id) => document.getElementById(id);
  const api = async (path, options = {}) => {
    const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    let response;
    try {
      response = await fetch(path, { ...options, headers });
    } catch {
      throw new Error("Could not reach Krikbuzz Live. Check your connection and try again.");
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error("The server returned an unreadable response.");
    }
    if (!response.ok) {
      if (response.status === 401 && state.token && !path.startsWith("/api/auth/")) {
        state.token = null;
        state.user = null;
        localStorage.removeItem("krikbuzz-token");
        localStorage.removeItem("krikbuzz-user");
        refreshAuthUI();
      }
      throw new Error(payload.error || `Request failed (${response.status}).`);
    }
    return payload;
  };

  function readStoredUser() {
    try {
      return JSON.parse(localStorage.getItem("krikbuzz-user") || "null");
    } catch {
      return null;
    }
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (character) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[character]);
  }

  function setMessage(node, text, isError = false) {
    node.textContent = text;
    node.classList.toggle("is-error", isError);
  }

  function refreshAuthUI() {
    el("user-status").textContent = state.user ? state.user.name : "Guest";
    el("signout-button").classList.toggle("hidden", !state.user);
    el("auth-panel").classList.toggle("authenticated", Boolean(state.user));
    el("chat-input").disabled = !state.user;
    el("chat-input").placeholder = state.user
      ? "Share the moment with other fans..."
      : "Sign in below to join the conversation.";
    el("chat-submit").disabled = !state.user;
    el("prediction-submit").disabled = !state.user;
    el("prediction-options").disabled = !state.user;
  }

  function renderScore() {
    const match = state.match;
    if (!match) return;
    const isLive = match.status === "LIVE";
    const statusText = isLive ? "LIVE" : "INNINGS BREAK";
    el("top-match-status").textContent = statusText;
    el("score-match-status").textContent = statusText;
    el("top-match-status").parentElement.classList.toggle("is-break", !isLive);
    el("score-match-status").parentElement.classList.toggle("is-break", !isLive);
    el("innings-label").textContent = match.innings === 1 ? "1ST INNINGS" : "2ND INNINGS";
    el("match-cycle").textContent = match.cycle > 1 ? `DEMO MATCH · ${match.cycle}` : "DEMO MATCH";
    el("batting-team").textContent = match.battingTeam;
    el("bowling-team").textContent = match.bowlingTeam;
    el("team-initial").textContent = match.battingTeam.slice(0, 1);
    el("opponent-initial").textContent = match.bowlingTeam.slice(0, 1);
    el("batting-label").textContent = isLive ? "Batting" : "Innings break";
    el("bowling-label").textContent = isLive ? "Bowling" : "Innings break";
    el("score-runs").textContent = match.runs;
    el("score-wickets").textContent = match.wickets;
    el("score-overs").textContent = match.overs;
    el("score-runrate").textContent = Number(match.runRate).toFixed(2);
    el("score-innings").textContent = match.innings;
    el("score-last-updated").textContent = match.updatedAt
      ? `Updated ${new Date(match.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`
      : "Waiting for the first delivery";
    renderPredictionPrompt();
  }

  function predictionOver() {
    if (!state.match) return 1;
    const expected = Math.floor(state.match.legalBalls / 6) + 1;
    const started = state.balls.some((ball) => ball.cycle === state.match.cycle && ball.innings === state.match.innings && ball.overNumber === expected);
    return started ? expected + 1 : expected;
  }

  function renderPredictionPrompt() {
    if (!state.match) return;
    el("prediction-prompt").textContent = `Predict the total runs in over ${predictionOver()}.`;
  }

  function renderBallFeed() {
    const feed = el("ball-feed");
    const balls = state.balls.slice(-60).reverse();
    updateBallCount();
    if (!balls.length) {
      feed.innerHTML = '<li id="feed-empty" class="empty-state"><span class="loader-dot"></span>Waiting for the next ball...</li>';
      return;
    }
    feed.innerHTML = balls.map(ballMarkup).join("");
  }

  function ballMarkup(ball) {
    const scoreClass = ball.wicket ? "is-wicket" : ball.batRuns >= 4 ? "is-boundary" : "";
    const badge = ball.wicket ? "W" : ball.delivery === "wide" ? "Wd" : ball.delivery === "no-ball" ? "Nb" : `${ball.totalRuns}`;
    const ariaScore = ball.totalRuns === 1 ? "1 run" : `${ball.totalRuns} runs`;
    const details = ball.wicket ? `${escapeHtml(ball.bowler)} · ${escapeHtml(ball.wicket)}` : `${escapeHtml(ball.batter)} · ${escapeHtml(ball.bowler)}`;
    return `<li class="ball-row" data-seq="${ball.seq}">
      <span class="ball-score ${scoreClass}" aria-label="${ball.wicket ? "Wicket" : ariaScore}">${badge}</span>
      <span class="ball-copy"><strong class="ball-commentary">${escapeHtml(ball.commentary || "Delivery recorded.")}</strong><span>${details}</span></span>
      <span class="ball-over">${escapeHtml(ball.over)}</span>
    </li>`;
  }

  function updateBallCount() {
    el("ball-count").textContent = `${state.lastSeq} ${state.lastSeq === 1 ? "ball" : "balls"}`;
  }

  function prependBall(ball) {
    const feed = el("ball-feed");
    const empty = el("feed-empty");
    if (empty) empty.remove();
    const template = document.createElement("template");
    template.innerHTML = ballMarkup(ball);
    feed.prepend(template.content.firstElementChild);
    while (feed.querySelectorAll(".ball-row").length > 60) feed.lastElementChild.remove();
    updateBallCount();
  }

  function rememberBall(ball) {
    if (state.ballSeqs.has(ball.seq)) return false;
    state.ballSeqs.add(ball.seq);
    state.balls.push(ball);
    state.lastSeq = Math.max(state.lastSeq, ball.seq);
    while (state.balls.length > 1000) {
      const removed = state.balls.shift();
      state.ballSeqs.delete(removed.seq);
    }
    return true;
  }

  async function loadLeaderboard() {
    try {
      const { leaderboard } = await api("/api/matches/demo/leaderboard");
      const list = el("leaderboard-list");
      if (!leaderboard.length) {
        list.innerHTML = '<li class="leaderboard-empty">Predictions will appear here.</li>';
        return;
      }
      list.innerHTML = leaderboard.slice(0, 5).map((row, index) =>
        `<li class="leaderboard-row"><span class="leaderboard-person"><span class="rank-num">0${index + 1}</span>${escapeHtml(row.name)}</span><span class="leaderboard-points">${row.points} pts</span></li>`,
      ).join("");
    } catch (error) {
      setMessage(el("prediction-message"), error.message, true);
    }
  }

  function renderSummary(summary) {
    if (!summary) return;
    el("summary-empty").classList.add("hidden");
    el("summary-content").classList.remove("hidden");
    el("summary-score").textContent = `${summary.team} · ${summary.score} in ${summary.overs} overs`;
    el("summary-highlights").replaceChildren(...summary.highlights.map((highlight) => {
      const item = document.createElement("li");
      item.textContent = highlight;
      return item;
    }));
  }

  async function loadSummaries() {
    try {
      const { summaries } = await api("/api/matches/demo/summaries");
      renderSummary(summaries[summaries.length - 1]);
    } catch (error) {
      el("summary-empty").textContent = error.message;
    }
  }

  function addChatMessage(message) {
    if (!message || state.chatIds.has(message.id)) return;
    state.chatIds.add(message.id);
    const container = el("chat-messages");
    const empty = container.querySelector(".chat-empty");
    if (empty) empty.remove();
    const line = document.createElement("div");
    line.className = "chat-line";
    const name = document.createElement("span");
    name.className = "chat-name";
    name.textContent = message.name;
    const text = document.createElement("span");
    text.className = "chat-text";
    text.textContent = message.text;
    const time = document.createElement("time");
    time.className = "chat-time";
    time.dateTime = message.timestamp;
    time.textContent = new Date(message.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    line.append(name, text, time);
    container.append(line);
    while (container.children.length > 100) container.firstElementChild.remove();
    container.scrollTop = container.scrollHeight;
  }

  function handleLiveMessage(message) {
    if (message.type === "ball" && Number.isSafeInteger(message.seq)) {
      if (rememberBall(message)) prependBall(message);
      if (state.match && message.seq > state.scoreSeq && message.cycle === state.match.cycle && message.innings === state.match.innings) {
        state.match.runs += message.totalRuns;
        state.match.wickets += message.wicket ? 1 : 0;
        state.match.legalBalls += message.legal ? 1 : 0;
        state.match.overs = `${Math.floor(state.match.legalBalls / 6)}.${state.match.legalBalls % 6}`;
        state.match.runRate = state.match.legalBalls
          ? Number(((state.match.runs * 6) / state.match.legalBalls).toFixed(2))
          : 0;
        state.match.updatedAt = message.timestamp;
        state.match.lastSeq = message.seq;
        state.scoreSeq = message.seq;
      } else if (state.match && message.seq > state.scoreSeq && (message.cycle !== state.match.cycle || message.innings !== state.match.innings)) {
        loadMatch();
      }
      renderScore();
      renderBallFeed();
      renderPredictionPrompt();
      if (state.match && (state.match.legalBalls % 6 === 0 || message.wicket)) loadLeaderboard();
      return;
    }
    if (message.type === "commentary" && Number.isSafeInteger(message.seq)) {
      const ball = state.balls.find((item) => item.seq === message.seq);
      if (ball) ball.commentary = message.commentary;
      const commentary = el("ball-feed").querySelector(`[data-seq="${message.seq}"] .ball-commentary`);
      if (commentary) commentary.textContent = message.commentary;
      return;
    }
    if (message.type === "chat") addChatMessage(message.message);
    if (message.type === "score" && message.match) {
      state.match = message.match;
      state.scoreSeq = message.match.lastSeq || state.scoreSeq;
      renderScore();
      loadLeaderboard();
      loadSummaries();
      return;
    }
    if (message.type === "summary") renderSummary(message.summary);
  }

  async function loadMatch() {
    if (state.socket) state.socket.close();
    const matches = await api("/api/matches");
    state.match = matches.matches.find((item) => item.id === "demo");
    if (!state.match) throw new Error("The demo match is unavailable.");
    state.scoreSeq = state.match.lastSeq || 0;
    const feed = await api(`/api/matches/demo/balls?since=${state.lastSeq}`);
    for (const ball of feed.balls) {
      rememberBall(ball);
    }
    renderScore();
    renderBallFeed();
    loadLeaderboard();
    loadSummaries();
    connectSocket();
  }

  function setConnection(connected) {
    const status = el("connection-status");
    status.classList.toggle("is-offline", !connected);
    status.querySelector("span:last-child").textContent = connected ? "Live feed connected" : "Reconnecting to live feed";
  }

  function connectSocket() {
    if (state.socket) state.socket.close();
    clearTimeout(state.reconnectTimer);
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${scheme}//${location.host}/ws?matchId=demo&since=${state.scoreSeq}`);
    state.socket = socket;
    socket.addEventListener("open", () => {
      state.reconnectDelay = 500;
      setConnection(true);
    });
    socket.addEventListener("message", (event) => {
      try {
        handleLiveMessage(JSON.parse(event.data));
      } catch {
        setConnection(false);
      }
    });
    socket.addEventListener("close", () => {
      setConnection(false);
      state.reconnectTimer = setTimeout(() => {
        state.reconnectDelay = Math.min(state.reconnectDelay * 1.8, 10_000);
        connectSocket();
      }, state.reconnectDelay);
    });
    socket.addEventListener("error", () => setConnection(false));
  }

  el("login-tab").addEventListener("click", () => setAuthMode("login"));
  el("signup-tab").addEventListener("click", () => setAuthMode("signup"));

  function setAuthMode(mode) {
    state.authMode = mode;
    const signup = mode === "signup";
    el("login-tab").classList.toggle("active", !signup);
    el("signup-tab").classList.toggle("active", signup);
    el("login-tab").setAttribute("aria-selected", String(!signup));
    el("signup-tab").setAttribute("aria-selected", String(signup));
    el("auth-form").setAttribute("aria-labelledby", signup ? "signup-tab" : "login-tab");
    el("name-field").classList.toggle("hidden", !signup);
    el("auth-name").required = signup;
    el("auth-password").autocomplete = signup ? "new-password" : "current-password";
    el("auth-submit").textContent = signup ? "Create account" : "Sign in";
    setMessage(el("auth-message"), "");
  }

  el("auth-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const body = {
      email: form.get("email"),
      password: form.get("password"),
      ...(state.authMode === "signup" ? { name: form.get("name") } : {}),
    };
    const button = el("auth-submit");
    button.disabled = true;
    setMessage(el("auth-message"), "One moment...");
    try {
      const endpoint = state.authMode === "signup" ? "/api/auth/signup" : "/api/auth/login";
      const result = await api(endpoint, { method: "POST", body: JSON.stringify(body) });
      state.token = result.token;
      state.user = result.user;
      localStorage.setItem("krikbuzz-token", state.token);
      localStorage.setItem("krikbuzz-user", JSON.stringify(state.user));
      refreshAuthUI();
      setMessage(el("auth-message"), `Welcome, ${state.user.name}.`);
      loadLeaderboard();
    } catch (error) {
      setMessage(el("auth-message"), error.message, true);
    } finally {
      button.disabled = false;
    }
  });

  el("signout-button").addEventListener("click", () => {
    state.token = null;
    state.user = null;
    localStorage.removeItem("krikbuzz-token");
    localStorage.removeItem("krikbuzz-user");
    refreshAuthUI();
    setAuthMode("login");
  });

  el("prediction-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!state.user || !state.match) {
      setMessage(el("prediction-message"), "Sign in to make a prediction.", true);
      return;
    }
    const button = el("prediction-submit");
    button.disabled = true;
    try {
      const bucket = new FormData(event.currentTarget).get("bucket");
      const result = await api("/api/matches/demo/predictions", {
        method: "POST",
        body: JSON.stringify({ innings: state.match.innings, over: predictionOver(), bucket }),
      });
      setMessage(el("prediction-message"), `Locked for over ${result.prediction.over}. Good luck!`);
      loadLeaderboard();
    } catch (error) {
      setMessage(el("prediction-message"), error.message, true);
    } finally {
      button.disabled = !state.user;
    }
  });

  el("chat-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!state.user) {
      setMessage(el("chat-message"), "Sign in below to join the conversation.", true);
      return;
    }
    const input = el("chat-input");
    const button = el("chat-submit");
    button.disabled = true;
    try {
      await api("/api/matches/demo/chat", { method: "POST", body: JSON.stringify({ text: input.value }) });
      input.value = "";
      setMessage(el("chat-message"), "");
    } catch (error) {
      setMessage(el("chat-message"), error.message, true);
    } finally {
      button.disabled = !state.user;
    }
  });

  el("ask-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = el("ask-input");
    const answer = el("ask-answer");
    answer.classList.remove("hidden");
    answer.textContent = "Checking the match data...";
    try {
      const result = await api("/api/matches/demo/ask", {
        method: "POST",
        body: JSON.stringify({ question: input.value }),
      });
      answer.textContent = result.answer;
    } catch (error) {
      answer.textContent = error.message;
    }
  });

  refreshAuthUI();
  loadMatch().catch((error) => {
    el("feed-error").textContent = error.message;
    el("feed-error").classList.remove("hidden");
    setConnection(false);
  });
})();

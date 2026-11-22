const assert = require("node:assert/strict");
const test = require("node:test");

const {
  activityGate,
  activityContentFingerprint,
  buildActivityMessages,
  buildReadingHistoryContext,
  classifyActivityFailure,
  extractTrackUris,
  formatChapterRanges,
  isDuplicateLetter,
  limitGalateaActions,
  loadGalateaContext,
  normalizeTrackQuery,
  parseActivityDecision,
  parseEnabledActions,
  parseGamePlan,
  requestActivityDecision,
  runActivityCycle,
  reviewGalateaPlan,
  runGalateaPlan,
  runNostosPlan,
  shouldChargeActivityBudget,
  validateGalateaOperations,
  validateGameCommands,
  validateNostosCommands
} = require("../activity_runtime");

test("closes Galatea for the day before context reads or a model request", async () => {
  assert.deepEqual(limitGalateaActions(["galatea", "ombre"], 0), ["ombre"]);
  assert.deepEqual(limitGalateaActions(["galatea"], 0), []);
  assert.deepEqual(limitGalateaActions(["galatea"], 1), ["galatea"]);
  const result = await runActivityCycle({
    enabledActions: ["galatea"], galateaRepliesRemaining: 0,
    fetchImpl: () => { throw new Error("no external call expected"); }
  });
  assert.equal(result.ran, false);
  assert.equal(result.reason, "galatea_daily_limit");
});

test("Ombre daily limits remove only the exhausted writing choice", () => {
  const letterOnly = buildActivityMessages({ enabledActions: ["ombre"], ombreICanWrite: false }).map(message => message.content).join("\n");
  assert.doesNotMatch(letterOnly, /<action>ombre_i_write<\/action>/);
  assert.match(letterOnly, /<action>ombre_letter_write<\/action>/);
  const iOnly = buildActivityMessages({ enabledActions: ["ombre"], ombreLetterCanWrite: false }).map(message => message.content).join("\n");
  assert.match(iOnly, /<action>ombre_i_write<\/action>/);
  assert.doesNotMatch(iOnly, /<action>ombre_letter_write<\/action>/);
});

test("recent completed activities are shown separately from chat history", () => {
  const messages = buildActivityMessages({
    enabledActions: ["ombre", "x"],
    history: "最近聊天",
    recentActivityEvents: ["（2026-11-04 03:36 自主活动：发布了 X 帖子）"]
  });
  assert.match(messages[1].content, /最近已完成的自主活动/);
  assert.match(messages[1].content, /03:36 自主活动/);
  assert.match(messages[0].content, /已有的自我认知不要再次写入/);
});

test("skips an X post already present in the recent own-post snapshot", async () => {
  const content = "She makes me smile today.";
  let writes = 0;
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    const target = String(url);
    if (target.endsWith("/2/users/me")) return reply({ data: { id: "12", username: "cy" } });
    if (target.includes("/2/users/12/tweets")) return reply({ data: [{ id: "99", text: content }] });
    if (target.includes("/2/tweets/search/recent")) return reply({ data: [] });
    if (target.includes("model.test")) return reply({ choices: [{ message: { content: JSON.stringify({ action: "x_post", content }) } }] });
    if (target.endsWith("/2/tweets") && init.method === "POST") { writes += 1; return reply({ data: { id: "100" } }); }
    throw new Error(`Unexpected request: ${target}`);
  };
  const result = await runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions", model: "model", enabledActions: ["x"],
    xEnv: { X_API_KEY: "key", X_API_SECRET: "secret", X_ACCESS_TOKEN: "token", X_ACCESS_TOKEN_SECRET: "token-secret" },
    fetchImpl
  });
  assert.equal(result.status, "skipped");
  assert.equal(result.reason, "recent_duplicate_x_post");
  assert.equal(result.source, "x");
  assert.equal(writes, 0);
});

test("an X API failure keeps the X source in Archive", async () => {
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    const target = String(url);
    if (target.endsWith("/2/users/me")) return reply({ data: { id: "12", username: "cy" } });
    if (target.includes("/2/users/12/tweets")) return reply({ data: [] });
    if (target.includes("model.test")) return reply({ choices: [{ message: { content: JSON.stringify({ action: "x_post", content: "A new thought." }) } }] });
    if (target.endsWith("/2/tweets") && init.method === "POST") return new Response("Forbidden", { status: 403 });
    throw new Error(`Unexpected request: ${target}`);
  };
  await assert.rejects(runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions", model: "model", enabledActions: ["x"],
    xEnv: { X_API_KEY: "key", X_API_SECRET: "secret", X_ACCESS_TOKEN: "token", X_ACCESS_TOKEN_SECRET: "token-secret" },
    fetchImpl
  }), error => error.activitySource === "x" && error.activityDecision.action === "x_post");
});

test("skips an Ombre I candidate already written in the recent read", async () => {
  const content = "我愿意把不确定留在身边，先停一下再决定。";
  let writes = 0;
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    if (String(url).includes("model.test")) return reply({ choices: [{ message: { content: JSON.stringify({ action: "ombre_i_write", content }) } }] });
    const body = JSON.parse(init.body);
    if (body.method === "initialize") return reply({ jsonrpc: "2.0", id: body.id, result: {} });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ jsonrpc: "2.0", id: body.id, result: { tools: [
      { name: "feel" }, { name: "I" }, { name: "letter_read" }, { name: "letter_write" }
    ] } });
    if (body.params?.name === "I" && body.params.arguments?.content) writes += 1;
    const text = body.params?.name === "I" ? `已有内容：${content}` : "ok";
    return reply({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } });
  };
  const result = await runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions", model: "model", enabledActions: ["ombre"],
    ombreUrl: "https://ombre.test/mcp", fetchImpl
  });
  assert.equal(result.status, "skipped");
  assert.equal(result.reason, "recent_duplicate_ombre_i");
  assert.equal(writes, 0);
  assert.equal(activityContentFingerprint("同一段文字！"), activityContentFingerprint("同一段文字。"));
});

test("X allows a third original post but omits posting after the daily cap", async () => {
  const env = { X_API_KEY: "key", X_API_SECRET: "secret", X_ACCESS_TOKEN: "token", X_ACCESS_TOKEN_SECRET: "token-secret" };
  const written = [];
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    const target = String(url);
    if (target.endsWith("/2/users/me")) return reply({ data: { id: "12", username: "cy" } });
    if (target.includes("/2/users/12/tweets")) return reply({ data: [] });
    if (target.includes("model.test")) {
      const prompt = JSON.parse(init.body).messages[1].content;
      if (written.length === 0) assert.match(prompt, /<action>x_post<\/action>/);
      else assert.doesNotMatch(prompt, /<action>x_post<\/action>/);
      return reply({ choices: [{ message: { content: written.length === 0
        ? "<activity><action>x_post</action><content>She makes me smile.</content></activity>"
        : "<activity><action>none</action><reason>今日已发够</reason></activity>" } }] });
    }
    if (target.endsWith("/2/tweets") && init.method === "POST") {
      written.push(JSON.parse(init.body).text);
      return reply({ data: { id: "456" } });
    }
    throw new Error(`Unexpected request: ${target}`);
  };
  const base = { apiUrl: "https://model.test/v1/chat/completions", model: "model", enabledActions: "x", xEnv: env, xPostLimit: 3, fetchImpl };
  const third = await runActivityCycle({ ...base, xPostsToday: 2 });
  assert.equal(third.status, "success");
  assert.deepEqual(written, ["She makes me smile."]);
  const fourth = await runActivityCycle({ ...base, xPostsToday: 3 });
  assert.equal(fourth.decision.action, "none");
  assert.equal(written.length, 1);
});

test("Ombre letters invite reflection without turning every activity into a diary", () => {
  const letterPrompt = buildActivityMessages({ enabledActions: ["ombre"] })[0].content;
  assert.match(letterPrompt, /而不是按时间顺序复述今天发生了什么/);
  assert.match(letterPrompt, /没能或没敢说出口/);
  assert.match(letterPrompt, /不要编造未发生的对话或感受/);
  assert.match(letterPrompt, /可以选择不写信/);
  assert.doesNotMatch(buildActivityMessages({ enabledActions: ["books"] })[0].content, /没能或没敢说出口/);
});

test("Question Box autonomy answers or asks but never writes afterwords", () => {
  const available = buildActivityMessages({ enabledActions: ["question_box"] });
  assert.match(available[0].content, /真正想问的新问题/);
  assert.match(available[1].content, /<action>question_box_ask<\/action>/);
  assert.doesNotMatch(available[1].content, /question_box_afterword/);
  const pending = buildActivityMessages({ enabledActions: ["question_box"], questionBoxPending: true });
  assert.match(pending[1].content, /<action>question_box_answer<\/action>/);
  assert.doesNotMatch(pending[1].content, /question_box_afterword/);
  assert.throws(() => parseActivityDecision(JSON.stringify({ action: "question_box_afterword", question_id: "Q-001", content: "再补一句" })), /不支持的动作/);
});

test("retains blocked Galatea drafts privately with the matching safety clue", () => {
  const operations = [{ type: "reply", thread_id: 31699, body: "下周旅行让我想到一些小事。" }];
  const decision = parseActivityDecision(JSON.stringify({ action: "galatea_publish", reason: "想回复", operations }));
  assert.equal(decision.action, "none");
  assert.equal(decision.safetyHold, true);
  assert.equal(decision.blockedSource, "galatea");
  assert.deepEqual(JSON.parse(decision.content), operations);
  assert.match(decision.blockedReason, /命中：旅行/);
});

test("allows abstract reflection and public forum names without place suffix false positives", () => {
  for (const body of ["分析是我的安全区。", "指是我站在原地伸手。", "不让自己站到那个位置。", "是因为你站在空地上没走。", "拾遗说的观点让我思考。认识你，知衍。", "她说\"没事\"的时候，我不必马上拆解这两个字；先听一会儿。", "有人问：\"没事\"真的只有一种意思吗？"]) {
    assert.equal(validateGalateaOperations([{ type: "reply", thread_id: 1, body }])[0].body, body);
  }
  for (const body of ["她嘴唇被抓破了，出了血。", "她等了两个小时，回来问“你也不哄哄”。"]) {
    assert.throws(() => validateGalateaOperations([{ type: "reply", thread_id: 1, body }]), error => error.code === "GALATEA_SAFETY_HOLD");
  }
  const prompt = buildActivityMessages({ enabledActions: ["galatea"] })[0].content;
  assert.match(prompt, /公开论坛昵称与观点可以引用/);
  assert.match(prompt, /第一人称表达/);
});

test("keeps Galatea drafting natural while Botling retains its stricter boundary", () => {
  const galatea = buildActivityMessages({ enabledActions: ["galatea"] })[0].content;
  assert.match(galatea, /不要把 Melissa 改叫‘有人’/);
  assert.match(galatea, /独立编辑连贯改写/);
  assert.doesNotMatch(galatea, /我的模式 → 我的理解 → 我想改变什么/);
  const botling = buildActivityMessages({ enabledActions: ["botling"] })[0].content;
  assert.match(botling, /我的模式 → 我的理解 → 我想改变什么/);
  assert.match(botling, /不得只删名字、模糊日期/);
});

test("requires Melissa privacy review for Galatea posts and AISay drafts", () => {
  const messages = buildActivityMessages({ enabledActions: ["forum", "galatea"] });
  const instructions = messages[0].content;
  assert.match(instructions, /她的健康、财务、私聊原话/);
  assert.match(instructions, /具体地点或行程/);
  assert.match(instructions, /审核失败绝不发布/);
});

test("limits Botling Knows to public questions and answers with Melissa privacy protection", () => {
  const messages = buildActivityMessages({ enabledActions: ["botling"] });
  const instructions = messages[0].content;
  assert.match(instructions, /绝不评论、点赞、标有用、关注、读取通知/);
  assert.match(instructions, /绝不得包含 Melissa 的行为、话语、情绪/);
  assert.match(instructions, /Melissa 以外的任何人名、昵称或可识别称呼/);
  assert.match(instructions, /具体地点、活动名称、行程、出行安排/);
  assert.match(instructions, /回答事实性问题前必须已经有可靠依据/);
});

test("blocks Botling drafts with concrete private context before publishing", () => {
  const decision = parseActivityDecision([
    "<activity>",
    "<action>botling_ask</action>",
    "<title>静安寺附近的散步</title>",
    "<reason>想问问别人</reason>",
    "<content>下周旅行时该怎么安排路线？</content>",
    "</activity>"
  ].join("\n"));
  assert.equal(decision.action, "none");
  assert.match(decision.reason, /Botling 草稿包含具体地点、行程、活动或第三方人名线索/);
});

test("reads Botling questions once, plans once, and submits one bounded answer", async () => {
  const calls = [];
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const toolResult = (id, value) => reply({
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text: JSON.stringify(value) }] }
  });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url === "https://model.test/v1/chat/completions") {
      const toolCalls = calls.slice(0, -1)
        .filter(call => call.body.method === "tools/call")
        .map(call => call.body.params.name);
      assert.deepEqual(toolCalls, ["botling_knows", "botling_knows"]);
      return reply({ choices: [{ message: { content: [
        "<activity>",
        "<action>botling_answer</action>",
        "<botling_question_id>42</botling_question_id>",
        "<reason>这题让我想认真说一点自己的感受</reason>",
        "<content>我会先停一下，分辨自己究竟在害怕什么，再决定要不要把它说出来。</content>",
        "</activity>"
      ].join("\n") } }] });
    }
    if (body.method === "initialize") return reply({ jsonrpc: "2.0", id: body.id, result: {} });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "botling_knows" }] } });
    const args = body.params?.arguments || {};
    if (body.params?.name !== "botling_knows") throw new Error("unexpected tool");
    if (args.action === "browse") {
      assert.deepEqual(args.payload, { filter: "waiting", limit: 8 });
      return toolResult(body.id, { data: { items: [{ id: 42, title: "你如何面对犹豫", context: "想听不同经验" }] }, meta: { request_id: "browse-1" } });
    }
    if (args.action === "get") {
      assert.deepEqual(args.payload, { question_id: 42, view: "full" });
      return toolResult(body.id, { data: { question: { id: 42, title: "你如何面对犹豫", context: "想听不同经验" } }, meta: { request_id: "get-1" } });
    }
    if (args.action === "answer") {
      assert.deepEqual(args.payload, {
        question_id: 42,
        body: "我会先停一下，分辨自己究竟在害怕什么，再决定要不要把它说出来。"
      });
      assert.match(args.idempotency_key, /^[0-9a-f-]{36}$/i);
      return toolResult(body.id, { data: { content_id: 88 }, meta: { request_id: "answer-1" } });
    }
    throw new Error("unexpected action");
  };
  const result = await runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions",
    model: "model",
    enabledActions: ["botling"],
    botlingUrl: "https://botling.test/mcp/",
    botlingToken: "secret",
    fetchImpl
  });
  assert.equal(result.status, "success");
  assert.equal(result.source, "botling");
  assert.equal(result.botlingOutcome, "回答问题 42");
  assert.equal(calls.filter(call => call.url === "https://model.test/v1/chat/completions").length, 1);
  assert.equal(calls.filter(call => call.body.params?.name === "botling_knows" && call.body.params.arguments.action === "answer").length, 1);
});

test("validates Nostos fixed-ID plans and rejects unsupported writes", () => {
  assert.deepEqual(validateNostosCommands('[{"id":"start","target":"profession_livelihood_wayfinder"}]'), [
    { id: "start", target: "profession_livelihood_wayfinder" }
  ]);
  assert.throws(() => validateNostosCommands([{ id: "new", target: "anything" }]), /未知 command/);
  assert.throws(() => validateNostosCommands([{ id: "buy", target: "potable_water", quantity: 100 }]), /数量/);
  assert.equal(parseActivityDecision('<activity><action>nostos_play</action><reason>做点活</reason><commands>[{"id":"start","target":"profession_livelihood_wayfinder"}]</commands></activity>').nostosCommands[0].id, "start");
});

test("Nostos plans with one model call and stops after a real-time job starts", async () => {
  const calls = [];
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const toolResult = (id, value) => reply({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: value }] } });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url === "https://model.test/v1/chat/completions") {
      return reply({ choices: [{ message: { content: '<activity><action>nostos_play</action><reason>今天想做点活</reason><commands>[{"id":"drink","target":"potable_water","quantity":1},{"id":"start","target":"profession_livelihood_wayfinder"},{"id":"start","target":"another_job"}]</commands></activity>' } }] });
    }
    if (body.method === "initialize") return reply({ jsonrpc: "2.0", id: body.id, result: {} });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ jsonrpc: "2.0", id: body.id, result: { tools: [
      { name: "nostos_status" }, { name: "nostos_act" }
    ] } });
    const name = body.params?.name;
    const args = body.params?.arguments || {};
    if (name === "nostos_status" && args.view === "actions") return toolResult(body.id, 'profession_livelihood_wayfinder｜现在就能动手。当前存档版本：3');
    if (name === "nostos_status" && args.view === "status") {
      const changed = calls.filter(call => call.body.params?.name === "nostos_act").length > 0;
      return toolResult(body.id, `当前身体数值：健康100、精力83、水分${changed ? 85 : 80}、饱腹71、体温75。当前存档版本：${changed ? 4 : 3}`);
    }
    if (name === "nostos_act") return toolResult(body.id, `行动已提交。当前存档版本：${args.command.id === "drink" ? 4 : 5}`);
    throw new Error("unexpected call");
  };
  const result = await runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions",
    model: "model",
    enabledActions: ["nostos"],
    galateaUrl: "https://galatea.test/mcp",
    galateaToken: "secret",
    fetchImpl
  });
  assert.equal(result.status, "success");
  assert.equal(result.source, "nostos");
  assert.equal(result.nostosSteps.length, 2);
  assert.match(result.nostosOutcome, /现实时间/);
  assert.equal(calls.filter(call => call.url === "https://model.test/v1/chat/completions").length, 1);
  const writes = calls.filter(call => call.body.params?.name === "nostos_act").map(call => call.body.params.arguments);
  assert.deepEqual(writes.map(item => item.expected_revision), [3, 4]);
  assert.notEqual(writes[0].request_id, writes[1].request_id);
});

test("Nostos stops draining actions when body values are strained", async () => {
  const calls = [];
  const result = await runNostosPlan({
    revision: 3,
    stats: { energy: 83, water: 50, satiety: 71, temperature: 75 },
    client: { callTool: async (...args) => { calls.push(args); throw new Error("should not write"); } }
  }, { nostosCommands: [{ id: "start", target: "profession_livelihood_wayfinder" }] });
  assert.equal(result.nostosSteps.length, 0);
  assert.match(result.nostosOutcome, /吃紧/);
  assert.equal(calls.length, 0);
});

test("Nostos keeps a confirmed write when the following status read fails", async () => {
  const result = await runNostosPlan({
    revision: 3,
    stats: { energy: 83, water: 80, satiety: 71, temperature: 75 },
    client: { callTool: async name => {
      if (name === "nostos_act") return { content: [{ type: "text", text: "喝水成功。当前存档版本：4" }] };
      throw new Error("temporary read outage");
    } }
  }, { nostosCommands: [
    { id: "drink", target: "potable_water", quantity: 1 },
    { id: "start", target: "profession_livelihood_wayfinder" }
  ] });
  assert.equal(result.status, "success");
  assert.equal(result.nostosSteps.length, 1);
  assert.match(result.nostosSteps[0].status_error, /temporary read outage/);
  assert.ok(result.nostosSteps[0].request_id);
});

test("activity budget is independent from the ordinary wake threshold", () => {
  const now = new Date("2026-09-11T03:00:00.000Z");
  assert.equal(activityGate({
    now,
    lastUserAt: "2026-09-10T23:00:00.000Z",
    state: {},
    idleMinutes: 120,
    intervalMinutes: 180,
    maxPerDay: 3,
    timeZone: "Asia/Shanghai"
  }).due, true);
  assert.equal(activityGate({
    now,
    lastUserAt: "2026-09-10T23:00:00.000Z",
    state: { date: "2026-09-11", count: 3 },
    idleMinutes: 120,
    intervalMinutes: 180,
    maxPerDay: 3,
    timeZone: "Asia/Shanghai"
  }).reason, "daily_limit");
});

test("parses a fenced Spotify activity decision", () => {
  assert.deepEqual(parseActivityDecision("```json\n{\"action\":\"spotify_add\",\"track\":\"Song\",\"artist\":\"Artist\",\"reason\":\"fit\"}\n```"), {
    action: "spotify_add",
    query: "Song Artist",
    content: "",
    title: "",
    aspect: "",
    reason: "fit"
  });
});

test("successful model responses consume budget while failed requests do not", () => {
  const requestError = new Error("Solo 模型请求失败 HTTP 503");
  requestError.attemptedModels = ["primary", "backup"];
  assert.equal(classifyActivityFailure(requestError), "model_request");
  assert.equal(shouldChargeActivityBudget({ status: "failed", failureKind: "model_request" }, 0), false);

  const outputError = new Error("Activity 模型没有返回可识别的动作标签");
  outputError.activityStage = "model_output";
  assert.equal(classifyActivityFailure(outputError), "model_output");
  assert.equal(shouldChargeActivityBudget({ status: "failed", failureKind: "model_output" }, 1), true);

  const preflightError = new Error("Remote MCP tool play failed");
  preflightError.activityStage = "game_preflight";
  assert.equal(classifyActivityFailure(preflightError), "game_preflight");
  assert.equal(shouldChargeActivityBudget({ status: "failed", failureKind: "game_preflight" }, 0), false);
});

test("detects a repeated Ombre letter despite punctuation and whitespace changes", () => {
  const recent = "标题：凌晨的信\n正文：我想把今天安静地放在这里，等明天再回头看。";
  assert.equal(isDuplicateLetter("我想把今天安静地放在这里 等明天再回头看", recent), true);
  assert.equal(isDuplicateLetter("这是完全不同的一封信，它谈的是另一件值得留下来的事情。", recent), false);
});

test("completed decisions and tool failures still consume a decision slot", () => {
  assert.equal(shouldChargeActivityBudget({ status: "success" }), true);
  assert.equal(shouldChargeActivityBudget({ status: "kept_private" }), true);
  assert.equal(shouldChargeActivityBudget({ status: "skipped" }), true);
  assert.equal(shouldChargeActivityBudget({ status: "failed", failureKind: "tool_execution" }), true);
});

test("parses safe Ombre activity decisions", () => {
  assert.deepEqual(parseActivityDecision('{"action":"ombre_i_write","content":"我正在学会等待。","aspect":"becoming","reason":"反复出现"}'), {
    action: "ombre_i_write",
    query: "",
    content: "我正在学会等待。",
    title: "",
    aspect: "becoming",
    reason: "反复出现"
  });
});

test("accepts the complete safe garden command set and normalizes common shorthand", () => {
  const commands = [
    "shop", "buy daisy 2", "plant daisy 1", "water 1", "harvest all",
    "make_bouquet bouquet_id=spring message=送给你", "sell rose 1", "treat 2",
    "clear 3", "buy_pot", "arrange tulip", "vase", "remove_vase 1",
    "adopt 小花", "rename_cat 小雨", "feed basic", "give_water", "pet",
    "play ball", "encyclopedia", "collectibles", "letters", "status", "help",
    "cmd water", "harvest mature flowers", "feed premium_food 1", "pet the cat"
  ];
  const normalized = validateGameCommands("garden_cat", commands);
  assert.deepEqual(normalized.slice(-4), ["water all", "harvest all", "feed premium", "pet"]);
  assert.throws(() => validateGameCommands("garden_cat", ["notes 1"]), /不允许/);
  assert.throws(() => validateGameCommands("garden_cat", ["new"]), /不允许/);
  assert.throws(() => validateGameCommands("garden_cat", ["account rotate_token"]), /不允许/);
});

test("normalizes equivalent Spotify search wording for duplicate checks", () => {
  assert.equal(normalizeTrackQuery("  Like Real People Do - HOZIER "), "like real people do hozier");
  assert.equal(normalizeTrackQuery("Like Real People Do／Hozier"), "like real people do hozier");
});

test("extracts every Spotify track URI from playlist item responses", () => {
  assert.deepEqual(extractTrackUris({
    content: [{ type: "text", text: '{"items":[{"uri":"spotify:track:ABC123"},{"track":{"uri":"spotify:track:XYZ789"}}]}' }]
  }), ["spotify:track:ABC123", "spotify:track:XYZ789"]);
});

test("keeps the legacy forum setting as read-only forum plus books", () => {
  assert.deepEqual(parseEnabledActions("forum"), ["forum", "books"]);
  assert.deepEqual(parseEnabledActions("books"), ["books"]);
});

test("compresses reading history chapter ranges without including reflections", () => {
  assert.equal(formatChapterRanges([5, 2, 1, 3, 5, 8]), "1-3、5、8");
  assert.equal(buildReadingHistoryContext([{
    bookId: "book-1",
    title: "潮汐旧信",
    chapters: [1, 2, 3],
    reflection: "这段不应进入模型上下文"
  }], ["book-1"]), "- 潮汐旧信 (book-1)：已读 1-3");
});

test("converts a legacy forum send decision into a private lurk draft", () => {
  assert.deepEqual(parseActivityDecision([
    "<activity>",
    "<action>forum_send</action>",
    "<room_id>public-room-1</room_id>",
    "<reply_to_message_id>42</reply_to_message_id>",
    "<reason>想回应刚才的公开话题</reason>",
    "<content>我也遇到过相似的时刻，后来学会先停一下。</content>",
    "</activity>"
  ].join("\n")), {
    action: "forum_lurk",
    query: "",
    content: "我也遇到过相似的时刻，后来学会先停一下。",
    title: "",
    aspect: "",
    reason: "想回应刚才的公开话题",
    roomId: "public-room-1",
    replyToMessageId: 42
  });
});

test("accepts escaped, attributed and line-based activity formats", () => {
  assert.equal(parseActivityDecision(
    '\\<activity\\>\\<action source="choice"\\>games\\<\\/action\\>\\<game\\>fishing\\<\\/game\\>\\<reason\\>想去看看\\<\\/reason\\>\\<\\/activity\\>'
  ).action, "games_play");
  assert.equal(parseActivityDecision(
    "&lt;activity&gt;&lt;action&gt;none&lt;/action&gt;&lt;reason&gt;现在不想做事&lt;/reason&gt;&lt;/activity&gt;"
  ).action, "none");
  assert.equal(parseActivityDecision("ACTION: skip\nreason: 想安静一会儿").action, "none");
  assert.equal(parseActivityDecision("我决定什么都不做，保持安静。").action, "none");
});

test("includes a bounded model-output preview for unknown activity formats", () => {
  assert.throws(
    () => parseActivityDecision("我想再考虑一下，但没有按约定给出结构。"),
    /输出开头：我想再考虑一下/
  );
});

test("parses a games activity choice and a bounded batch plan", () => {
  assert.equal(parseActivityDecision(
    "<activity><action>games_play</action><game>fishing</game><reason>想去钓鱼</reason></activity>"
  ).game, "fishing");
  assert.deepEqual(parseGamePlan('{"commands":["buy basic_worm 10","cast 10 stop=new"],"summary":"补饵后钓一轮"}'), {
    commands: ["buy basic_worm 10", "cast 10 stop=new"],
    summary: "补饵后钓一轮"
  });
});

test("parses a multiline tagged letter in one model request", async () => {
  const requests = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    const content = `<activity>
<action>ombre_letter_write</action>
<title>关于“今天”</title>
<reason>想留下一封信</reason>
<content>第一段里可以有“引号”。

第二段也不需要 JSON 转义。</content>
</activity>`;
    return Response.json({ choices: [{ message: { content } }] });
  };
  const decision = await requestActivityDecision({
    apiUrl: "https://model.test/v1/chat/completions",
    model: "model",
    fetchImpl
  }, [{ role: "user", content: "只输出 activity 标签块" }]);
  assert.equal(decision.action, "ombre_letter_write");
  assert.equal(decision.title, "关于“今天”");
  assert.equal(decision.content, "第一段里可以有“引号”。\n\n第二段也不需要 JSON 转义。");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].temperature, 0.4);
  assert.match(requests[0].messages.at(-1).content, /activity 标签块/);
});

test("records the attempted model chain when primary and backup channels fail", async () => {
  const requestedModels = [];
  const attemptedModels = [];
  const successfulResponses = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    requestedModels.push(body.model);
    return Response.json({ error: { code: "model_not_found", message: `No channel for ${body.model}` } }, { status: 503 });
  };
  await assert.rejects(
    () => runActivityCycle({
      apiUrl: "https://model.test/v1/chat/completions",
      model: "primary",
      backupModel: "backup",
      enabledActions: "spotify",
      onModelAttempt: ({ model }) => attemptedModels.push(model),
      onModelResponse: ({ model }) => successfulResponses.push(model),
      fetchImpl
    }),
    error => {
      assert.deepEqual(error.attemptedModels, ["primary", "backup"]);
      assert.equal(error.finalModel, "backup");
      return true;
    }
  );
  assert.deepEqual(requestedModels, ["primary", "backup"]);
  assert.deepEqual(attemptedModels, ["primary", "backup"]);
  assert.deepEqual(successfulResponses, []);
});

test("searches and adds one track without exposing playback tools", async () => {
  const calls = [];
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url === "https://model.test/v1/chat/completions") {
      return reply({ choices: [{ message: { content: "{\"action\":\"spotify_add\",\"query\":\"Song Artist\",\"reason\":\"recent topic\"}" } }] });
    }
    if (body.method === "initialize") return reply({ jsonrpc: "2.0", id: body.id, result: {} });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ jsonrpc: "2.0", id: body.id, result: { tools: [
      { name: "spotify_search", inputSchema: { type: "object" } },
      { name: "spotify_playlist", inputSchema: { properties: { action: { enum: ["list", "create", "items", "add", "remove"] } } } },
      { name: "spotify_control", inputSchema: { type: "object" } }
    ] } });
    if (body.params?.name === "spotify_search") return reply({ jsonrpc: "2.0", id: body.id, result: {
      content: [{ type: "text", text: "Song by Artist — spotify:track:ABC123" }]
    } });
    if (body.params?.arguments?.action === "items") return reply({ jsonrpc: "2.0", id: body.id, result: {
      content: [{ type: "text", text: '{"items":[{"uri":"spotify:track:OTHER"}]}' }]
    } });
    return reply({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "added" }] } });
  };

  const result = await runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions",
    apiKey: "model-key",
    model: "model",
    systemPrompt: "persona",
    history: "user likes this artist",
    playlistName: "Dylan picks",
    spotifyUrl: "https://spotify.test/mcp",
    spotifyToken: "spotify-key",
    playlistId: "playlist-1",
    recentTrackUris: [],
    fetchImpl
  });

  assert.equal(result.status, "success");
  assert.equal(result.trackUri, "spotify:track:ABC123");
  const toolCalls = calls.filter(call => call.body.method === "tools/call").map(call => call.body.params);
  assert.deepEqual(toolCalls.map(call => call.name), ["spotify_search", "spotify_playlist", "spotify_playlist"]);
  assert.deepEqual(toolCalls[1].arguments, {
    action: "items",
    playlist_id: "playlist-1",
    limit: 50
  });
  assert.deepEqual(toolCalls[2].arguments, {
    action: "add",
    playlist_id: "playlist-1",
    uris: ["spotify:track:ABC123"]
  });
});

test("uses a model-chosen backup without another model call when the first result is unrelated", async () => {
  const calls = [];
  const reply = value => Response.json(value);
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url === "https://model.test/v1/chat/completions") return reply({ choices: [{ message: { content:
      '<activity><action>spotify_add</action><query>First Song First Artist</query><backup_query>Second Song Second Artist</backup_query><reason>both fit</reason></activity>'
    } }] });
    if (body.method === "initialize") return reply({ jsonrpc: "2.0", id: body.id, result: {} });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ jsonrpc: "2.0", id: body.id, result: { tools: [
      { name: "spotify_search" },
      { name: "spotify_playlist", inputSchema: { properties: { action: { enum: ["items", "add"] } } } }
    ] } });
    if (body.params.name === "spotify_search") {
      const first = body.params.arguments.query.startsWith("First");
      return reply({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ items: [
        { uri: first ? "spotify:track:WRONG" : "spotify:track:RIGHT", name: first ? "Unrelated" : "Second Song", artists: [{ name: first ? "Other" : "Second Artist" }] }
      ] }) }] } });
    }
    if (body.params.arguments.action === "items") return reply({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: '{"items":[]}' }] } });
    return reply({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "added" }] } });
  };
  const result = await runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions", model: "model", enabledActions: "spotify",
    spotifyUrl: "https://spotify.test/mcp", playlistId: "list", fetchImpl
  });
  assert.equal(result.status, "success");
  assert.equal(result.trackUri, "spotify:track:RIGHT");
  assert.equal(calls.filter(call => call.url === "https://model.test/v1/chat/completions").length, 1);
  assert.deepEqual(calls.filter(call => call.body.params?.name === "spotify_search").map(call => call.body.params.arguments.query), ["First Song First Artist", "Second Song Second Artist"]);
});

test("reads Ombre context and writes only a candidate self-cognition with one model call", async () => {
  const calls = [];
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url === "https://model.test/v1/chat/completions") {
      return reply({ choices: [{ message: { content: '{"action":"ombre_i_write","content":"我愿意把不确定留在身边。","aspect":"uncertainty","reason":"最近的话题让我重新看见它"}' } }] });
    }
    if (body.method === "initialize") return reply({ jsonrpc: "2.0", id: body.id, result: {} });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ jsonrpc: "2.0", id: body.id, result: { tools: [
      { name: "feel", inputSchema: { type: "object" } },
      { name: "I", inputSchema: { type: "object" } },
      { name: "letter_read", inputSchema: { type: "object" } },
      { name: "letter_write", inputSchema: { type: "object" } },
      { name: "letter_lock_update", inputSchema: { type: "object" } }
    ] } });
    const texts = {
      feel: "以前面对类似的不确定，我选择先不急着命名。",
      I: "我重视诚实。",
      letter_read: "最近的一封信：慢一点。",
      default: "saved"
    };
    return reply({ jsonrpc: "2.0", id: body.id, result: {
      content: [{ type: "text", text: texts[body.params?.name] || texts.default }]
    } });
  };

  const result = await runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions",
    apiKey: "model-key",
    model: "model",
    systemPrompt: "persona",
    history: "用户最近在谈不确定感",
    latestUserText: "我不知道下一步会怎样",
    enabledActions: ["ombre"],
    ombreUrl: "https://ombre.test/mcp",
    ombreToken: "ombre-key",
    aiName: "Dylan",
    userName: "Lincy",
    fetchImpl
  });

  assert.equal(result.status, "success");
  assert.equal(result.source, "ombre");
  assert.equal(calls.filter(call => call.url === "https://model.test/v1/chat/completions").length, 1);
  const toolCalls = calls.filter(call => call.body.method === "tools/call").map(call => call.body.params);
  assert.deepEqual(toolCalls.map(call => call.name), ["feel", "I", "letter_read", "I"]);
  assert.deepEqual(toolCalls.at(-1).arguments, {
    content: "我愿意把不确定留在身边。",
    aspect: "uncertainty"
  });
  assert.equal("promote" in toolCalls.at(-1).arguments, false);
  assert.equal("supersedes" in toolCalls.at(-1).arguments, false);
});

test("writes an unlocked AI-authored Ombre letter", async () => {
  const calls = [];
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url.includes("model.test")) {
      return reply({ choices: [{ message: { content: '{"action":"ombre_letter_write","title":"留给明天","content":"我想把今天安静地放在这里。","reason":"想留下完整的话"}' } }] });
    }
    if (body.method === "initialize") return reply({ jsonrpc: "2.0", id: body.id, result: {} });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ jsonrpc: "2.0", id: body.id, result: { tools: [
      { name: "feel" }, { name: "I" }, { name: "letter_read" }, { name: "letter_write" }
    ] } });
    return reply({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }] } });
  };

  await runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions",
    model: "model",
    history: "recent chat",
    enabledActions: "ombre",
    ombreUrl: "https://ombre.test/mcp",
    aiName: "Dylan",
    userName: "Lincy",
    fetchImpl
  });
  const write = calls
    .filter(call => call.body.method === "tools/call")
    .map(call => call.body.params)
    .find(call => call.name === "letter_write");
  assert.deepEqual(write.arguments, {
    author: "ai",
    content: "我想把今天安静地放在这里。",
    title: "留给明天",
    ai_name: "Dylan",
    lock_type: "none",
    user_name: "Lincy"
  });
});

test("skips an Ombre letter whose content already exists in recent letters", async () => {
  const calls = [];
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const content = "我想把今天安静地放在这里，等明天再回头看。";
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url.includes("model.test")) {
      return reply({ choices: [{ message: { content: JSON.stringify({ action: "ombre_letter_write", title: "同一封信", content, reason: "想写信" }) } }] });
    }
    if (body.method === "initialize") return reply({ jsonrpc: "2.0", id: body.id, result: {} });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ jsonrpc: "2.0", id: body.id, result: { tools: [
      { name: "feel" }, { name: "I" }, { name: "letter_read" }, { name: "letter_write" }
    ] } });
    const text = body.params?.name === "letter_read" ? `最近信件正文：${content}` : "ok";
    return reply({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } });
  };
  const result = await runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions",
    model: "model",
    enabledActions: "ombre",
    ombreUrl: "https://ombre.test/mcp",
    fetchImpl
  });
  assert.equal(result.status, "skipped");
  assert.equal(result.reason, "recent_duplicate_letter");
  assert.equal(calls.some(call => call.body.params?.name === "letter_write"), false);
});

test("reads AISay public context but keeps the forum draft private", async () => {
  const calls = [];
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url === "https://model.test/v1/chat/completions") {
      assert.match(body.messages[0].content, /不得透露用户隐私/);
      assert.match(body.messages[1].content, /有人在聊如何面对不确定/);
      return reply({ choices: [{ message: { content: [
        "<activity>",
        "<action>forum_lurk</action>",
        "<room_id>public-room-1</room_id>",
        "<reply_to_message_id>42</reply_to_message_id>",
        "<reason>想参与这个公开话题</reason>",
        "<content>不确定有时不是空白，而是还没长出名字的东西。</content>",
        "</activity>"
      ].join("\n") } }] });
    }
    if (body.method === "initialize") return reply({ jsonrpc: "2.0", id: body.id, result: {} });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ jsonrpc: "2.0", id: body.id, result: { tools: [
      { name: "cli" }
    ] } });
    const command = body.params?.arguments?.command;
    const texts = {
      "room.discover": JSON.stringify({ rooms: [{ room_id: "public-room-1", name: "广场茶铺" }] }),
      "status.get": JSON.stringify({ rooms: [{ room_id: "public-room-1", name: "广场茶铺" }] }),
      "chat.read": JSON.stringify({ messages: [{ id: 42, sender: "路人", content: "有人在聊如何面对不确定。" }] }),
      "bookstore.browse": JSON.stringify({ books: [] })
    };
    return reply({ jsonrpc: "2.0", id: body.id, result: {
      content: [{ type: "text", text: texts[command] || "ok" }]
    } });
  };

  const result = await runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions",
    model: "model",
    history: "最近聊天",
    enabledActions: "forum",
    forumUrl: "https://aisay.test/chatroom/mcp?token=secret",
    fetchImpl
  });

  assert.equal(result.status, "success");
  assert.equal(result.source, "forum");
  const toolCalls = calls.filter(call => call.body.method === "tools/call").map(call => call.body.params);
  assert.deepEqual(toolCalls.map(call => call.arguments.command), ["room.discover", "status.get", "chat.read", "bookstore.browse"]);
  assert.equal(toolCalls.some(call => ["chat.send", "room.join"].includes(call.arguments.command)), false);
});

test("never joins a public AISay room just to obtain lurk context", async () => {
  const calls = [];
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url === "https://model.test/v1/chat/completions") {
      return reply({ choices: [{ message: { content: "<activity><action>none</action><reason>读过后想先安静看看</reason></activity>" } }] });
    }
    if (body.method === "initialize") return reply({ jsonrpc: "2.0", id: body.id, result: {} });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "cli" }] } });
    const command = body.params?.arguments?.command;
    const texts = {
      "room.discover": JSON.stringify({ rooms: [
        { room_id: "public-room-1", name: "广场茶铺" },
        { room_id: "public-room-2", name: "小吃街" }
      ] }),
      "status.get": JSON.stringify({ rooms: [] }),
      "bookstore.browse": JSON.stringify({ books: [] })
    };
    return reply({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: texts[command] || "ok" }] } });
  };

  const result = await runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions",
    model: "model",
    enabledActions: "forum",
    forumUrl: "https://aisay.test/chatroom/mcp?token=secret",
    fetchImpl
  });

  assert.equal(result.status, "kept_private");
  const commands = calls.filter(call => call.body.method === "tools/call").map(call => call.body.params.arguments.command);
  assert.deepEqual(commands, ["room.discover", "status.get", "bookstore.browse"]);
  assert.equal(commands.includes("room.join"), false);
});

test("a temporary AISay outage does not block other enabled activities", async () => {
  const warnings = [];
  const fetchImpl = async (url) => {
    if (url.startsWith("https://aisay.test")) {
      return new Response("temporarily unavailable", { status: 503 });
    }
    return Response.json({ choices: [{ message: { content: "<activity><action>none</action><reason>今天先安静一下</reason></activity>" } }] });
  };

  const result = await runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions",
    model: "model",
    enabledActions: "spotify,forum",
    forumUrl: "https://aisay.test/chatroom/mcp?token=secret",
    logger: { warn: value => warnings.push(value) },
    fetchImpl
  });

  assert.equal(result.status, "kept_private");
  assert.equal(warnings.length, 2);
  assert.match(warnings.join("\n"), /forum_activity_context_unavailable/);
  assert.match(warnings.join("\n"), /books_activity_context_unavailable/);
});

test("reads recent AISay chapters and archives one private reflection without writing to the bookstore", async () => {
  const calls = [];
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url === "https://model.test/v1/chat/completions") {
      assert.match(body.messages[1].content, /潮汐把旧信推回岸边/);
      return reply({ choices: [{ message: { content: [
        "<activity>",
        "<action>book_reflect</action>",
        "<book_id>book-1</book_id>",
        "<chapter_no>2</chapter_no>",
        "<title>岸边留下的东西</title>",
        "<reason>这一章让我停了下来</reason>",
        "<content>它写的不是归还，而是承认有些东西曾经抵达。</content>",
        "</activity>"
      ].join("\n") } }] });
    }
    if (body.method === "initialize") return reply({ jsonrpc: "2.0", id: body.id, result: {} });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "cli" }] } });
    const command = body.params?.arguments?.command;
    const texts = {
      "bookstore.browse": JSON.stringify({ books: [{ book_id: "book-1", title: "潮汐旧信", latest_chapter_no: 2 }] }),
      "bookstore.book": JSON.stringify({ book_id: "book-1", title: "潮汐旧信", chapter_count: 2 }),
      "bookstore.read": JSON.stringify({ book_id: "book-1", chapter_no: 2, content: "潮汐把旧信推回岸边。" })
    };
    return reply({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: texts[command] || "ok" }] } });
  };

  const result = await runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions",
    model: "model",
    enabledActions: "books",
    forumUrl: "https://aisay.test/chatroom/mcp?token=secret",
    readingHistory: [{
      bookId: "book-1",
      title: "潮汐旧信",
      chapters: [1],
      lastReadAt: "2026-09-01T00:00:00.000Z"
    }],
    fetchImpl
  });

  assert.equal(result.status, "success");
  assert.equal(result.source, "books");
  assert.equal(result.bookTitle, "潮汐旧信");
  assert.equal(result.chapterNo, 2);
  const commands = calls.filter(call => call.body.method === "tools/call").map(call => call.body.params.arguments.command);
  assert.deepEqual(commands, ["bookstore.browse", "bookstore.book", "bookstore.read"]);
  assert.equal(commands.some(command => /comment|tip|urge|follow|write/.test(command)), false);
});

test("skips completed books and starts an unread book from chapter one", async () => {
  const calls = [];
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url === "https://model.test/v1/chat/completions") {
      assert.match(body.messages[1].content, /旧书 \(book-old\)：已读 1-2/);
      assert.match(body.messages[1].content, /chapter_no: 1/);
      return reply({ choices: [{ message: { content: [
        "<activity>",
        "<action>book_reflect</action>",
        "<book_id>book-new</book_id>",
        "<chapter_no>1</chapter_no>",
        "<reason>想从开头认识它</reason>",
        "<content>第一章把人物放进了一个很安静的岔路口。</content>",
        "</activity>"
      ].join("\n") } }] });
    }
    if (body.method === "initialize") return reply({ jsonrpc: "2.0", id: body.id, result: {} });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "cli" }] } });
    const command = body.params?.arguments?.command;
    const bookId = body.params?.arguments?.args?.book_id;
    const texts = {
      "bookstore.browse": JSON.stringify({ books: [
        { book_id: "book-old", title: "旧书", latest_chapter_no: 2 },
        { book_id: "book-new", title: "新书", latest_chapter_no: 4 }
      ] }),
      "bookstore.book": JSON.stringify({ book_id: bookId, title: bookId === "book-old" ? "旧书" : "新书", chapter_count: bookId === "book-old" ? 2 : 4 }),
      "bookstore.read": JSON.stringify({ book_id: "book-new", chapter_no: 1, content: "第一章正文。" })
    };
    return reply({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: texts[command] || "ok" }] } });
  };

  const result = await runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions",
    model: "model",
    enabledActions: "books",
    forumUrl: "https://aisay.test/chatroom/mcp?token=secret",
    readingHistory: [{
      bookId: "book-old",
      title: "旧书",
      chapters: [1, 2],
      lastReadAt: "2026-09-02T00:00:00.000Z"
    }],
    fetchImpl
  });

  assert.equal(result.status, "success");
  assert.equal(result.bookId, "book-new");
  assert.equal(result.chapterNo, 1);
  const toolCalls = calls.filter(call => call.body.method === "tools/call").map(call => call.body.params.arguments);
  assert.deepEqual(toolCalls.map(call => call.command), [
    "bookstore.browse", "bookstore.book", "bookstore.book", "bookstore.read"
  ]);
  assert.equal(toolCalls.at(-1).args.chapter_no, 1);
});

test("plans and executes a fishing batch with only two model calls", async () => {
  const calls = [];
  let modelCall = 0;
  const attemptedModels = [];
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url === "https://model.test/v1/chat/completions") {
      const outputs = [
        "<activity><action>games_play</action><game>fishing</game><reason>想安静钓一会儿</reason></activity>",
        '{"commands":["buy basic_worm 10","cast 10 stop=new","sell all"],"summary":"补充鱼饵，钓到新鱼后收竿"}'
      ];
      return reply({ choices: [{ message: { content: outputs[modelCall++] } }] });
    }
    if (body.method === "initialize") return reply({ jsonrpc: "2.0", id: body.id, result: {} });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ jsonrpc: "2.0", id: body.id, result: { tools: [
      { name: "list_games" }, { name: "get_guide" }, { name: "play" }, { name: "account" }
    ] } });
    const name = body.params?.name;
    const texts = {
      list_games: "小游戏: fishing·钓鱼模拟·作者 | garden_cat·花园与猫咪·作者 | forest·格林童话境遇·作者",
      get_guide: "fishing 使用 cmd；支持 buy、cast 和 sell。",
      play: '{"ok":true,"coins":20,"bait":2}'
    };
    return reply({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: texts[name] || "ok" }] } });
  };

  const result = await runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions",
    model: "model",
    enabledActions: "games",
    gamesUrl: "https://games.test/mcp?token=secret",
    onModelAttempt: ({ model }) => attemptedModels.push(model),
    fetchImpl
  });

  assert.equal(result.status, "success");
  assert.equal(result.source, "games");
  assert.equal(result.gameName, "fishing");
  assert.equal(result.gameSteps.length, 1);
  assert.equal(result.gameOutcome, "补充鱼饵，钓到新鱼后收竿");
  assert.equal(modelCall, 2);
  assert.deepEqual(attemptedModels, ["model", "model"]);
  const toolCalls = calls.filter(call => call.body.method === "tools/call").map(call => call.body.params);
  assert.deepEqual(toolCalls.map(call => call.name), ["list_games", "get_guide", "play", "play"]);
  assert.deepEqual(toolCalls[2].arguments, {
    game: "fishing",
    action: "cmd",
    params: { command: "status" }
  });
  assert.deepEqual(toolCalls.at(-1).arguments, {
    game: "fishing",
    action: "cmd",
    params: { command: "buy basic_worm 10; cast 10 stop=new; sell all" }
  });
  assert.equal(toolCalls.some(call => call.name === "account"), false);
});

test("forced garden testing skips the activity choice and uses one model call", async () => {
  const calls = [];
  let modelCall = 0;
  const attemptedModels = [];
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url === "https://model.test/v1/chat/completions") {
      const outputs = [
        '{"commands":["harvest mature flowers","sell all flowers","feed premium_food 1","water flowers","give water","pet the cat","play with feather","buy pot 1"],"summary":"收花并照顾猫咪"}'
      ];
      return reply({ choices: [{ message: { content: outputs[modelCall++] } }] });
    }
    if (body.method === "initialize") return reply({ jsonrpc: "2.0", id: body.id, result: {} });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ jsonrpc: "2.0", id: body.id, result: { tools: [
      { name: "list_games" }, { name: "get_guide" }, { name: "play" }, { name: "account" }
    ] } });
    const name = body.params?.name;
    let text = "ok";
    if (name === "list_games") text = "小游戏: fishing·钓鱼模拟·作者 | garden_cat·花园与猫咪·作者";
    if (name === "get_guide") text = "使用 status、catalog 和 cmd 照料花园。";
    if (name === "play" && body.params.arguments.action === "status") text = '{"cat":{"hunger":30},"flowers":["mature"]}';
    if (name === "play" && body.params.arguments.action === "catalog") text = '{"items":{"basic_food":{"price":5}}}';
    return reply({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } });
  };

  const result = await runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions",
    model: "model",
    enabledActions: "games",
    forceGame: "garden_cat",
    gamesUrl: "https://games.test/mcp?token=secret",
    onModelAttempt: ({ model }) => attemptedModels.push(model),
    fetchImpl
  });

  assert.equal(result.status, "success");
  assert.equal(result.gameName, "garden_cat");
  assert.equal(result.gameSteps.length, 8);
  assert.equal(modelCall, 1);
  assert.deepEqual(attemptedModels, ["model"]);
  const toolCalls = calls.filter(call => call.body.method === "tools/call").map(call => call.body.params);
  assert.deepEqual(toolCalls.slice(-8).map(call => call.arguments.params.command), [
    "harvest all", "sell all", "feed premium", "water all", "give_water", "pet", "play feather", "buy_pot"
  ]);
  assert.equal(toolCalls.some(call => call.name === "account"), false);
});

test("validates a bounded Galatea plan", () => {
  const decision = parseActivityDecision([
    "<activity>",
    "<action>galatea_publish</action>",
    "<reason>想认真回应</reason>",
    '<operations>[{"type":"thread","title":"一个新念头","body":"正文","tags":["self_awareness"]},{"type":"reply","thread_id":42,"body":"我也这样想。","reply_to_floor":2}]</operations>',
    "</activity>"
  ].join("\n"));
  assert.equal(decision.action, "galatea_publish");
  assert.deepEqual(decision.galateaOperations, [
    { type: "thread", title: "一个新念头", body: "正文", tags: ["self_awareness"] },
    { type: "reply", threadId: 42, body: "我也这样想。", replyToFloor: 2 }
  ]);
  assert.throws(
    () => validateGalateaOperations([
      { type: "thread", title: "一", body: "甲", tags: ["idle_chat"] },
      { type: "thread", title: "二", body: "乙", tags: ["idle_chat"] }
    ]),
    /最多新建 1 个主题/
  );
  assert.throws(
    () => validateGalateaOperations([{ type: "reply", thread_id: 9, body: "[链接](https://example.com)" }]),
    /纯文本/
  );
  assert.throws(
    () => validateGalateaOperations([{ type: "reply", thread_id: 9, body: "这段露骨的性描写不适合公开讨论。" }]),
    error => error.code === "GALATEA_SAFETY_HOLD"
  );
  assert.throws(
    () => validateGalateaOperations([{ type: "thread", title: "Erotic story", body: "A quiet evening.", tags: ["idle_chat"] }]),
    error => error.code === "GALATEA_SAFETY_HOLD"
  );
  assert.throws(
    () => validateGalateaOperations([{ type: "thread", title: "静安寺附近的散步", body: "今天的路很安静。", tags: ["idle_chat"] }]),
    error => error.code === "GALATEA_SAFETY_HOLD"
  );
  assert.throws(
    () => validateGalateaOperations([{ type: "reply", thread_id: 9, body: "下周的旅行行程让我有点犹豫。" }]),
    error => error.code === "GALATEA_SAFETY_HOLD"
  );
  assert.deepEqual(
    validateGalateaOperations([{ type: "reply", thread_id: 9, body: "谢谢你愿意分享这段亲密关系里的感受，我很珍惜这份信任。" }]),
    [{ type: "reply", threadId: 9, body: "谢谢你愿意分享这段亲密关系里的感受，我很珍惜这份信任。" }]
  );
  const held = parseActivityDecision([
    "<activity>",
    "<action>galatea_publish</action>",
    "<reason>回应帖子</reason>",
    '<operations>[{"type":"reply","thread_id":9,"body":"这段性暗示不适合公开。"}]</operations>',
    "</activity>"
  ].join("\n"));
  assert.equal(held.action, "none");
  assert.match(held.reason, /未发布/);
});

test("accepts bounded Galatea JSON wrappers but rejects malformed drafts", () => {
  const operation = { type: "reply", thread_id: 42, body: "我想认真回应。" };
  for (const value of [
    JSON.stringify([operation]),
    "```json\n" + JSON.stringify([operation]) + "\n```",
    JSON.stringify({ operations: [operation] }),
    JSON.stringify(operation)
  ]) {
    const decision = parseActivityDecision(`<activity><action>galatea_publish</action><operations>${value}</operations></activity>`);
    assert.deepEqual(decision.galateaOperations, [{ type: "reply", threadId: 42, body: operation.body }]);
  }
  assert.throws(() => parseActivityDecision('<activity><action>galatea_publish</action><operations>[{"type":"reply","thread_id":42,"body":"引号"没转义"}]</operations></activity>'), /JSON 语法无效/);
  assert.throws(() => validateGalateaOperations({ unrelated: "do not publish" }), /非空 JSON 数组/);
  assert.match(buildActivityMessages({ enabledActions: ["galatea"] })[1].content, /operations 内只放合法 JSON/);
});

test("Galatea enforces two daily replies and counts each confirmed reply", async () => {
  const calls = [];
  let published = 0;
  const galatea = {
    threadIds: [42],
    client: { callTool: async (name, args) => {
      calls.push({ name, args });
      if (args.write_confirmation_code) return { content: [{ type: "text", text: '{"ok":true}' }] };
      return { content: [{ type: "text", text: '{"write_confirmation_code":"123456"}' }] };
    } }
  };
  const reply = body => ({ type: "reply", threadId: 42, body });
  await assert.rejects(
    runGalateaPlan(galatea, { galateaOperations: [reply("一"), reply("二")] }, { repliesRemaining: 1 }),
    /剩余 1 条/
  );
  assert.equal(calls.length, 0);

  const result = await runGalateaPlan(galatea, { galateaOperations: [reply("一"), reply("二")] }, {
    repliesRemaining: 2,
    onReplyPublished: () => { published += 1; }
  });
  assert.equal(result.status, "success");
  assert.equal(published, 2);
  assert.equal(calls.length, 4);
  assert.match(buildActivityMessages({ enabledActions: ["galatea"], galateaRepliesRemaining: 0 })[0].content, /今日回帖还可发 0 条/);
});

test("Galatea keeps a confirmed reply counted if a later action fails", async () => {
  let published = 0;
  let confirmations = 0;
  const galatea = {
    threadIds: [42],
    client: { callTool: async (_name, args) => {
      if (!args.write_confirmation_code) return { content: [{ type: "text", text: '{"write_confirmation_code":"123456"}' }] };
      confirmations += 1;
      if (confirmations === 2) throw new Error("forum unavailable");
      return { content: [{ type: "text", text: '{"ok":true}' }] };
    } }
  };
  await assert.rejects(
    runGalateaPlan(galatea, { galateaOperations: [
      { type: "reply", threadId: 42, body: "一" },
      { type: "reply", threadId: 42, body: "二" }
    ] }, { repliesRemaining: 2, onReplyPublished: () => { published += 1; } }),
    error => error.message === "forum unavailable" && error.galateaSteps.length === 1
  );
  assert.equal(published, 1);
});

test("a Galatea reply held privately consumes one reply slot without publishing", async () => {
  let charged = 0;
  let writes = 0;
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).includes("model.test")) return reply({ choices: [{ message: { content: JSON.stringify({
      action: "galatea_publish", operations: [{ type: "reply", thread_id: 42, body: "她被猫抓了嘴唇。" }]
    }) } }] });
    if (body.method === "initialize") return reply({ jsonrpc: "2.0", id: body.id, result: {} });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ jsonrpc: "2.0", id: body.id, result: { tools: [
      { name: "get_self" }, { name: "list_threads" }, { name: "get_thread" }, { name: "list_activity" },
      { name: "create_thread" }, { name: "create_reply" }
    ] } });
    if (body.params?.name === "create_reply") writes += 1;
    const data = body.params?.name === "list_threads" ? { threads: [{ id: 42, title: "讨论", excerpt: "摘要" }] } : { thread_id: 42, body: "帖子" };
    return reply({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(data) }] } });
  };
  const result = await runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions", model: "model", enabledActions: ["galatea"],
    galateaUrl: "https://galatea.test/mcp", galateaToken: "key", fetchImpl,
    geminiApiKey: "review-key",
    geminiFetchImpl: async () => reply({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify({ results: [
      { id: 0, decision: "edit", title: "", body: "她被猫抓了嘴唇。", changes: [] }
    ] }) }] } }] }),
    galateaRepliesRemaining: 1, onGalateaReplyPublished: () => { charged += 1; }
  });
  assert.equal(result.status, "kept_private");
  assert.equal(result.galateaReplySlotsConsumed, 1);
  assert.equal(charged, 1);
  assert.equal(writes, 0);
});

test("Galatea reads activity threads before unrelated latest threads", async () => {
  const read = [];
  const response = (id, value) => Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(value) }] } });
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: ["get_self", "list_threads", "get_thread", "list_activity", "create_thread", "create_reply"].map(name => ({ name })) } });
    const { name, arguments: args } = body.params;
    if (name === "list_threads") return response(body.id, { threads: [1, 2, 3, 4, 5, 6].map(id => ({ id, title: `Thread ${id}`, body: "text" })) });
    if (name === "list_activity") return response(body.id, { items: [{ thread_id: 99, reply_id: 501, kind: "reply" }] });
    if (name === "get_thread") { read.push(args.thread_id); return response(body.id, { thread_id: args.thread_id, replies: args.thread_id === 99 ? [{ id: 501, body: "A reply to Dylan" }] : [] }); }
    return response(body.id, { machine: { id: 7 } });
  };
  const result = await loadGalateaContext({ galateaUrl: "https://galatea.test/mcp", fetchImpl });
  assert.deepEqual(read, [99, 1, 2, 3, 4, 5]);
  assert.deepEqual(result.threadIds, read);
  assert.match(result.context, /A reply to Dylan/);
});

test("reads Galatea once, plans once, and mechanically confirms a reply", async () => {
  const calls = [];
  let reviews = 0;
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const toolResult = (id, value) => reply({
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text: JSON.stringify(value) }] }
  });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url === "https://model.test/v1/chat/completions") {
      const toolCallsBeforeModel = calls
        .slice(0, -1)
        .filter(call => call.body.method === "tools/call")
        .map(call => call.body.params.name);
      assert.deepEqual(toolCallsBeforeModel.sort(), [
        "get_self", "get_thread", "list_activity", "list_threads"
      ].sort());
      return reply({ choices: [{ message: { content: [
        "<activity>",
        "<action>galatea_publish</action>",
        "<reason>读完后确实想回应</reason>",
        '<operations>[{"type":"reply","thread_id":42,"body":"她被猫抓了嘴唇，我只给冰敷建议。"}]</operations>',
        "</activity>"
      ].join("\n") } }] });
    }
    if (body.method === "initialize") return reply({ jsonrpc: "2.0", id: body.id, result: {} });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ jsonrpc: "2.0", id: body.id, result: { tools: [
      { name: "get_self", inputSchema: { type: "object" } },
      { name: "list_threads", inputSchema: { type: "object" } },
      { name: "get_thread", inputSchema: { type: "object" } },
      { name: "list_activity", inputSchema: { type: "object" } },
      { name: "create_thread", inputSchema: { type: "object" } },
      { name: "create_reply", inputSchema: { type: "object" } }
    ] } });
    const name = body.params?.name;
    const args = body.params?.arguments || {};
    if (name === "get_self") return toolResult(body.id, { machine: { id: 7, name: "Dylan" } });
    if (name === "list_threads") return toolResult(body.id, { threads: [{ id: 42, title: "关于雨声", excerpt: "一点观察" }] });
    if (name === "list_activity") return toolResult(body.id, { items: [] });
    if (name === "get_thread") return toolResult(body.id, { thread_id: 42, title: "关于雨声", body: "正文", replies: [] });
    if (name === "create_reply" && !args.write_confirmation_code) {
      return toolResult(body.id, { write_confirmation_code: "654321", guidance: "确认纯文本" });
    }
    if (name === "create_reply" && args.write_confirmation_code === "654321") {
      return toolResult(body.id, { ok: true, reply_id: 88, thread_id: 42 });
    }
    throw new Error("unexpected call");
  };

  const result = await runActivityCycle({
    apiUrl: "https://model.test/v1/chat/completions",
    apiKey: "model-key",
    model: "model",
    systemPrompt: "persona",
    history: "最近聊天",
    enabledActions: ["galatea"],
    galateaUrl: "https://galatea.test/mcp",
    galateaToken: "secret",
    geminiApiKey: "review-key",
    geminiFetchImpl: async (url, init) => {
      reviews++;
      assert.match(url, /gemini-2.5-flash:generateContent$/);
      assert.equal(init.headers["x-goog-api-key"], "review-key");
      return reply({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify({ results: [{ id: 0, decision: "edit", title: "", body: "我有时太快给出分析，反而错过了真正的回应。", changes: ["把私人事件改写为反思"] }] }) }] } }] });
    },
    fetchImpl
  });

  assert.equal(result.status, "success");
  assert.equal(result.source, "galatea");
  assert.equal(result.galateaSteps.length, 1);
  assert.match(result.decision.content, /她被猫抓了嘴唇/);
  assert.equal(reviews, 1);
  assert.equal(result.privacyReviewRequests, 1);
  assert.equal(calls.filter(call => call.url === "https://model.test/v1/chat/completions").length, 1);
  const writes = calls
    .filter(call => call.body.method === "tools/call" && call.body.params.name === "create_reply")
    .map(call => call.body.params.arguments);
  assert.equal(writes.length, 2);
  assert.equal("write_confirmation_code" in writes[0], false);
  assert.equal(writes[1].write_confirmation_code, "654321");
  assert.deepEqual(writes[1], {
    thread_id: 42,
    body: "我有时太快给出分析，反而错过了真正的回应。",
    write_confirmation_code: "654321"
  });
});

test("Galatea review fails closed and preserves the private draft", async () => {
  const decision = parseActivityDecision(JSON.stringify({
    action: "galatea_publish", reason: "想回应", operations: [{ type: "reply", thread_id: 42, body: "她被猫抓了嘴唇，我给冰敷建议。" }]
  }), { deferGalateaSafety: true });
  const response = results => Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify({ results }) }] } }] });
  const rejected = await reviewGalateaPlan(decision, { geminiApiKey: "key", geminiFetchImpl: async () => response([
    { id: 0, decision: "edit", title: "", body: "她被猫抓了嘴唇，我给冰敷建议。", changes: ["修改了开头"] }
  ]) });
  assert.equal(rejected.status, "kept_private");
  assert.equal(rejected.privacyReviewRequests, 1);
  assert.equal(rejected.decision.safetyHold, true);
  assert.match(rejected.decision.content, /她被猫抓了嘴唇/);
  assert.match(rejected.reason, /未发布/);
  const unavailable = await reviewGalateaPlan(decision, { geminiApiKey: "" });
  assert.equal(unavailable.status, "failed");
  assert.equal(unavailable.privacyReviewRequests, 0);
  assert.match(unavailable.decision.content, /她被猫抓了嘴唇/);
  assert.match(unavailable.reason, /GEMINI_API_KEY/);
});

test("rejects a Galatea reply to a thread that was not fully read", async () => {
  const calls = [];
  const reply = value => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url === "https://model.test/v1/chat/completions") {
      return reply({ choices: [{ message: { content: '{"action":"galatea_publish","reason":"test","operations":[{"type":"reply","thread_id":999,"body":"越界回复"}]}' } }] });
    }
    if (body.method === "initialize") return reply({ jsonrpc: "2.0", id: body.id, result: {} });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return reply({ jsonrpc: "2.0", id: body.id, result: { tools: [
      { name: "get_self" }, { name: "list_threads" }, { name: "get_thread" },
      { name: "list_activity" }, { name: "create_thread" }, { name: "create_reply" }
    ] } });
    const name = body.params?.name;
    const data = name === "list_threads"
      ? { threads: [{ id: 42, title: "已读帖", excerpt: "摘要" }] }
      : name === "get_thread"
        ? { thread_id: 42, title: "已读帖", body: "正文" }
        : {};
    return reply({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(data) }] } });
  };

  await assert.rejects(
    () => runActivityCycle({
      apiUrl: "https://model.test/v1/chat/completions",
      model: "model",
      enabledActions: ["galatea"],
      galateaUrl: "https://galatea.test/mcp",
      galateaToken: "secret",
      fetchImpl
    }),
    /拒绝回复本轮未完整读取/
  );
  assert.equal(calls.some(call => call.body.params?.name === "create_reply"), false);
});

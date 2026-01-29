// ==UserScript==
// @name         小红书用户筛选助手
// @namespace    http://tampermonkey.net/
// @version      4.0.0
// @description  在小红书筛选符合条件的用户（真实鼠标悬停模式，避免反爬虫检测）
// @author       You
// @match        https://www.xiaohongshu.com/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @grant        GM_addStyle
// @run-at       document-start
// ==/UserScript==

(function() {
    'use strict';

    console.log('[XHS筛选] 脚本开始加载... v4.0.0 (真实鼠标悬停模式)');
    console.log('[XHS筛选] 新特性：贝塞尔曲线鼠标轨迹 + 自动化悬停控制器');

    // ==================== API 拦截系统 ====================
    // 用户数据缓存：存储从 API 响应中拦截到的用户信息
    const userDataCache = new Map();

    // hover_card 请求模板和队列管理
    const hoverCardState = {
        template: null,              // 请求模板(从真实请求中捕获)
        lastTemplateAt: 0,           // 模板捕获时间
        queue: [],                   // 待请求的 user_id 队列
        inFlight: false,             // 是否正在处理队列
        lastRequestAt: 0,            // 上次请求时间
        backoffUntil: 0,             // 限流退避时间
        MIN_INTERVAL_MS: 800,        // 最小请求间隔(毫秒)
        TEMPLATE_TTL_MS: 60 * 1000,  // 模板有效期(1分钟)
        MAX_QUEUE: 200               // 最大队列长度
    };

    // 自动触发 hover 的种子逻辑
    const hoverSeedState = {
        inProgress: false,
        lastAttemptAt: 0,
        attemptCount: 0,
        RETRY_INTERVAL_MS: 1500,
        MAX_ATTEMPTS: 8
    };

    function hasValidHoverTemplate() {
        return hoverCardState.template &&
            (Date.now() - hoverCardState.lastTemplateAt) <= hoverCardState.TEMPLATE_TTL_MS;
    }

    function findHoverCandidate() {
        const links = Array.from(document.querySelectorAll('a[href*="/user/"]'));
        for (const link of links) {
            if (link.dataset.xhsHoverTriggered) continue;
            const container = link.closest('.user-item-box, .user-info, .user-name-box, .comment-item') || link.parentElement;
            const target = container || link.parentElement || link;
            if (target && !target.dataset.xhsHoverTriggered) {
                return { link, target };
            }
        }
        return null;
    }

    async function ensureHoverCardTemplate(reason) {
        if (hasValidHoverTemplate()) return true;
        const now = Date.now();
        if (hoverSeedState.inProgress) return false;
        if (hoverSeedState.attemptCount >= hoverSeedState.MAX_ATTEMPTS) return false;
        if (now - hoverSeedState.lastAttemptAt < hoverSeedState.RETRY_INTERVAL_MS) return false;

        const candidate = findHoverCandidate();
        if (!candidate) return false;

        hoverSeedState.inProgress = true;
        hoverSeedState.lastAttemptAt = now;
        hoverSeedState.attemptCount += 1;

        candidate.link.dataset.xhsHoverTriggered = 'true';
        candidate.target.dataset.xhsHoverTriggered = 'true';

        console.log(`[XHS筛选] 🤖 自动触发 hover 以捕获模板 (原因: ${reason}, 尝试: ${hoverSeedState.attemptCount})`);
        await triggerUserCardHover(candidate.target);
        await new Promise(resolve => setTimeout(resolve, 800));

        hoverSeedState.inProgress = false;
        return hasValidHoverTemplate();
    }

    // 从 URL 中提取 user_id
    function extractUserIdFromHref(href) {
        if (!href) return null;
        const m = href.match(/\/user\/profile\/([^/?#]+)/i) || href.match(/\/user\/([^/?#]+)/i);
        return m ? m[1] : null;
    }

    // 构造带有指定 user_id 的请求体
    function buildBodyWithUserId(templateBody, userId) {
        if (!templateBody) return templateBody;

        // 尝试解析为 JSON
        try {
            const obj = JSON.parse(templateBody);
            const key = Object.keys(obj).find(k => /user.*id|uid|target/i.test(k)) || 'target_user_id';
            obj[key] = userId;
            return JSON.stringify(obj);
        } catch {}

        // 尝试解析为 URL 参数
        try {
            const params = new URLSearchParams(templateBody);
            if ([...params.keys()].length) {
                const key = [...params.keys()].find(k => /user.*id|uid|target/i.test(k)) || 'target_user_id';
                params.set(key, userId);
                return params.toString();
            }
        } catch {}

        return templateBody;
    }

    // 清理请求头
    function sanitizeHeaders(headers) {
        const h = { ...headers };
        delete h['content-length'];
        delete h['host'];
        delete h['cookie'];
        delete h['accept-encoding'];
        return h;
    }

    // 主动请求 hover_card API
    async function requestHoverCard(userId) {
        if (!userId) throw new Error('missing userId');

        const state = hoverCardState;

        // 检查模板是否有效
        if (!state.template || (Date.now() - state.lastTemplateAt) > state.TEMPLATE_TTL_MS) {
            throw new Error('no valid hover_card template');
        }

        // 检查是否在限流退避期
        if (Date.now() < state.backoffUntil) {
            throw new Error('backoff active');
        }

        // 限流控制
        const now = Date.now();
        const wait = Math.max(0, state.lastRequestAt + state.MIN_INTERVAL_MS - now);
        if (wait > 0) {
            await new Promise(resolve => setTimeout(resolve, wait));
        }
        state.lastRequestAt = Date.now();

        const t = state.template;
        const headers = sanitizeHeaders(t.headers);
        const body = buildBodyWithUserId(t.body, userId);

        // 构造完整 URL(如果需要添加参数)
        let url = t.url;
        if (url.includes('?')) {
            url += `&target_user_id=${userId}`;
        } else {
            url += `?target_user_id=${userId}`;
        }

        const res = await fetch(url, {
            method: t.method || 'POST',
            headers,
            body: t.method === 'POST' ? body : undefined,
            mode: 'cors',
            credentials: 'include'
        });

        // 处理限流
        if (res.status === 429) {
            state.backoffUntil = Date.now() + 10 * 1000;
            throw new Error('rate limited (429)');
        }

        if (!res.ok) {
            throw new Error(`http ${res.status}`);
        }

        const json = await res.json().catch(() => null);
        if (!json || json.code !== 0) {
            throw new Error('api error or invalid signature');
        }

        return json;
    }

    // 将 user_id 加入请求队列
    function enqueueHoverCard(userId) {
        if (!userId) return;

        const state = hoverCardState;

        // 检查是否已在缓存中且有有效的 API 数据（粉丝数 > 0）
        const cached = userDataCache.get(userId);
        if (cached && cached.followers !== undefined && cached.followers > 0) {
            return; // 已有有效数据,跳过
        }

        // 检查是否已在队列中
        if (state.queue.includes(userId)) {
            return;
        }

        // 检查队列是否已满
        if (state.queue.length >= state.MAX_QUEUE) {
            console.log('[XHS筛选] ⚠️ 请求队列已满,跳过');
            return;
        }

        state.queue.push(userId);
        console.log(`[XHS筛选] 📝 加入请求队列: ${userId} (队列长度: ${state.queue.length})`);

        // 触发队列处理
        processHoverCardQueue();
    }

    // 处理请求队列
    async function processHoverCardQueue() {
        const state = hoverCardState;

        if (state.inFlight) return; // 已在处理中
        if (state.queue.length === 0) return; // 队列为空

        state.inFlight = true;

        while (state.queue.length > 0) {
            const userId = state.queue.shift();

            try {
                console.log(`[XHS筛选] 🚀 正在请求用户数据: ${userId}`);
                const data = await requestHoverCard(userId);

                // 提取并缓存数据
                if (data.data) {
                    data.data.user_id = userId;
                    const userData = extractUserFromObject(data.data);
                    if (userData && userData.userId) {
                        userDataCache.set(userData.userId, userData);
                        console.log(`[XHS筛选] ✅ 成功获取用户数据: ${userData.nickname} (粉丝: ${userData.followers})`);

                        // 触发重新扫描
                        setTimeout(() => debouncedScanPage(), 100);
                    }
                }
            } catch (err) {
                console.warn(`[XHS筛选] ❌ 请求失败: ${userId} - ${err.message}`);

                // 如果是模板失效,自动触发 hover 并重试
                if (err.message.includes('no valid hover_card template')) {
                    state.queue.unshift(userId);
                    state.inFlight = false;
                    await ensureHoverCardTemplate('queue');
                    if (hasValidHoverTemplate()) {
                        processHoverCardQueue();
                    } else {
                        console.log('[XHS筛选] 💡 hover 模板未就绪，将在下次扫描时重试');
                    }
                    return;
                }
            }
        }

        state.inFlight = false;
    }

    // 从对象中提取用户信息
    function extractUserFromObject(obj) {
        if (!obj || typeof obj !== 'object') return null;

        // 【关键修复】先保存原始对象,用于提取评论内容
        const originalObj = obj;

        // 查找用户对象（可能在 user/author/user_info 等字段中）
        const userObj = obj.user || obj.author || obj.user_info || obj.userInfo || obj;
        if (!userObj) {
            console.log(`[XHS筛选] ⚠️ 未找到用户对象`);
            return null;
        }

        // 提取用户ID
        const userId = userObj.id || userObj.user_id || userObj.userId || userObj.uid;
        if (!userId) {
            // 【新增】输出对象的所有字段名,帮助诊断
            const keys = Object.keys(userObj);
            console.log(`[XHS筛选] ⚠️ 用户对象中未找到ID字段,可用字段:`, keys.join(', '));

            // 【新增】如果字段数量较少,输出完整对象
            if (keys.length <= 10) {
                console.log(`[XHS筛选] 🔍 完整用户对象:`, JSON.stringify(userObj, null, 2));
            }
            return null;
        }

        // 【调试】输出原始对象，查看实际字段名（仅输出一次，避免刷屏）
        if (!window._xhs_debug_logged) {
            console.log(`[XHS筛选] 🔍 原始用户对象示例:`, JSON.stringify(userObj, null, 2));
            window._xhs_debug_logged = true;
        }

        // 从 interact_info 或 basic_info 中提取数据（小红书 API 结构）
        const interactInfo = userObj.interact_info || {};
        const basicInfo = userObj.basic_info || {};

        // 解析数字（可能是字符串格式）
        const parseCount = (value) => {
            if (typeof value === 'number') return value;
            if (typeof value === 'string') return parseInt(value) || 0;
            return 0;
        };

        // 【关键修复】从原始对象提取评论内容,而不是从userObj
        const commentContent = originalObj.content || originalObj.comment_content || originalObj.text || originalObj.note_text || '';

        // 提取其他信息（尝试所有可能的字段名）
        const userData = {
            userId: String(userId),
            nickname: basicInfo.nickname || userObj.nickname || userObj.name || userObj.nick || userObj.userName || userObj.user_name || '',
            // 粉丝数：优先从 interact_info.fans 获取
            followers: parseCount(interactInfo.fans) || parseCount(userObj.fan_count) || parseCount(userObj.fans) ||
                      parseCount(userObj.fans_count) || parseCount(userObj.fansCount) || parseCount(userObj.followers) || 0,
            // 笔记数：尝试多种可能的字段名
            noteCount: parseCount(userObj.note_count) || parseCount(userObj.notes) || parseCount(userObj.noteCount) ||
                      parseCount(userObj.post_count) || parseCount(userObj.postCount) || 0,
            // 获赞数/互动数：从 interact_info.interaction 获取
            likes: parseCount(interactInfo.interaction) || parseCount(userObj.likes) || parseCount(userObj.like_count) ||
                  parseCount(userObj.likeCount) || parseCount(userObj.liked_count) || 0,
            // 关注数
            follows: parseCount(interactInfo.follows) || parseCount(userObj.follows) || parseCount(userObj.following) || 0,
            desc: basicInfo.desc || userObj.desc || userObj.description || userObj.intro || userObj.descText || '',
            avatar: basicInfo.images || userObj.avatar || userObj.image || userObj.imageb || userObj.images || '',
            // 【修复】评论内容 - 从原始对象提取,用于关键词匹配
            commentContent: commentContent,
            raw: userObj
        };

        return userData;
    }

    // 递归扫描对象，查找所有用户信息
    function scanObjectForUsers(data, found = []) {
        if (!data || typeof data !== 'object') return found;

        if (Array.isArray(data)) {
            data.forEach(item => scanObjectForUsers(item, found));
            return found;
        }

        // 检查当前对象是否包含用户信息
        const userData = extractUserFromObject(data);
        if (userData && userData.userId) {
            found.push(userData);
        }

        // 递归检查子对象
        for (const key of Object.keys(data)) {
            if (key === 'user' || key === 'author' || key === 'user_info' || key === 'userInfo') {
                const userData = extractUserFromObject(data[key]);
                if (userData && userData.userId) {
                    found.push(userData);
                }
            }
            scanObjectForUsers(data[key], found);
        }

        return found;
    }

    // 处理 API 响应文本
    function handleAPIResponse(text, url) {
        try {
            const json = JSON.parse(text);

            // 【调试】记录所有 API 请求和响应
            if (url.includes('/api/')) {
                console.log(`[XHS筛选] 📡 API 请求: ${url.split('?')[0]}`);
                console.log(`[XHS筛选] 📥 响应状态: code=${json.code}, success=${json.success}`);

                // 【新增】输出响应数据结构（仅输出一次，避免刷屏）
                if (!window._xhs_response_logged) {
                    console.log(`[XHS筛选] 📦 响应数据示例:`, JSON.stringify(json, null, 2).substring(0, 500));
                    window._xhs_response_logged = true;
                }
            }

            // 【特殊处理】hover_card 接口 - 用户卡片数据
            if (url.includes('/user/hover_card')) {
                console.log(`[XHS筛选] 🎯 拦截到用户卡片接口`);

                // hover_card 的数据结构可能在 data 字段中
                if (json.data) {
                    // 从 URL 参数中提取 user_id
                    const urlObj = new URL(url, 'https://www.xiaohongshu.com');
                    const userIdFromUrl = urlObj.searchParams.get('target_user_id') || urlObj.searchParams.get('user_id');

                    // 手动添加 user_id 到数据中
                    if (userIdFromUrl) {
                        json.data.user_id = userIdFromUrl;
                    }

                    const userData = extractUserFromObject(json.data);
                    if (userData && userData.userId) {
                        userDataCache.set(userData.userId, userData);
                        console.log(`[XHS筛选] 💾 缓存用户卡片: ${userData.nickname} (粉丝: ${userData.followers}, 笔记: ${userData.noteCount}, 获赞: ${userData.likes})`);

                        // 【新增】如果该用户已在匹配列表中，更新其详细信息
                        if (matchedUsers.has(userData.userId)) {
                            const existingUser = matchedUsers.get(userData.userId);
                            existingUser.followers = userData.followers;
                            existingUser.noteCount = userData.noteCount;
                            existingUser.likes = userData.likes;
                            matchedUsers.set(userData.userId, existingUser);
                            console.log(`[XHS筛选] ✅ 更新目标用户详细数据: ${userData.nickname}`);
                            updateStats();
                        }
                    }
                }
                return;
            }

            const users = scanObjectForUsers(json, []);

            // 【新增】输出扫描结果
            console.log(`[XHS筛选] 🔍 从响应中扫描到 ${users.length} 个用户`);

            if (users.length > 0) {
                // 存入缓存
                users.forEach(user => {
                    if (user.userId) {
                        const existing = userDataCache.get(user.userId);
                        // 只保留 API 数据，忽略 DOM 提取的不准确数据
                        if (existing) {
                            // 只有当新数据来自 API（有真实粉丝数）时才更新
                            // DOM 数据的 followers 通常不准确，只保留 API 数据
                            const merged = {
                                userId: user.userId,
                                nickname: user.nickname || existing.nickname,
                                desc: user.desc || existing.desc,
                                // 只有新数据更大时才更新（保护已有的准确 API 数据）
                                followers: (user.followers > existing.followers) ? user.followers : existing.followers,
                                noteCount: (user.noteCount > existing.noteCount) ? user.noteCount : existing.noteCount,
                                likes: (user.likes > existing.likes) ? user.likes : existing.likes,
                                timestamp: Date.now()
                            };
                            userDataCache.set(user.userId, merged);
                        } else {
                            // 新用户，只有当有真实数据时才缓存
                            if (user.followers > 0 || user.noteCount > 0) {
                                userDataCache.set(user.userId, user);
                            }
                        }

                        // 只输出有完整数据的用户
                        if (user.followers > 0 || user.noteCount > 0) {
                            console.log(`[XHS筛选] 💾 缓存: ${user.nickname} (粉丝: ${user.followers}, 笔记: ${user.noteCount})`);
                        }
                    }
                });
            } else {
                // 【新增】如果没有扫描到用户,输出警告
                console.log(`[XHS筛选] ⚠️ 该API响应中未找到用户数据`);
            }
        } catch (e) {
            // 非 JSON 响应，忽略
            if (url.includes('/api/')) {
                console.log(`[XHS筛选] ⚠️ 解析响应失败 (可能不是JSON):`, e.message);
            }
        }
    }

    // 拦截 XMLHttpRequest
    const originalXHROpen = XMLHttpRequest.prototype.open;
    const originalXHRSend = XMLHttpRequest.prototype.send;
    const originalXHRSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;

    XMLHttpRequest.prototype.open = function(method, url) {
        this._xhs_url = url;
        this._xhs_method = method;
        this._xhs_headers = {};
        return originalXHROpen.apply(this, arguments);
    };

    XMLHttpRequest.prototype.setRequestHeader = function(name, value) {
        if (!this._xhs_headers) this._xhs_headers = {};
        this._xhs_headers[name] = value;
        return originalXHRSetRequestHeader.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function(body) {
        // 【新增】捕获 hover_card 请求模板
        if (this._xhs_url && this._xhs_url.includes('/api/sns/web/v1/user/hover_card')) {
            hoverCardState.template = {
                url: this._xhs_url,
                method: this._xhs_method || 'POST',
                headers: this._xhs_headers || {},
                body: body ? String(body) : ''
            };
            hoverCardState.lastTemplateAt = Date.now();
            console.log('[XHS筛选] 📋 已捕获 hover_card 请求模板 (XHR)');
        }

        this.addEventListener('load', function() {
            if (this.responseType === '' || this.responseType === 'text' || this.responseType === 'json') {
                const text = this.responseText;
                if (text && this._xhs_url) {
                    handleAPIResponse(text, this._xhs_url);
                }
            }
        });
        return originalXHRSend.apply(this, arguments);
    };

    // 拦截 Fetch
    const originalFetch = window.fetch;
    window.fetch = async function(...args) {
        // 【新增】捕获 hover_card 请求模板
        try {
            const input = args[0];
            const init = args[1] || {};
            const url = typeof input === 'string' ? input : input?.url || '';

            if (url.includes('/api/sns/web/v1/user/hover_card')) {
                const req = input instanceof Request ? input.clone() : new Request(input, init);
                const headers = {};
                req.headers.forEach((v, k) => { headers[k] = v; });
                const body = await req.clone().text().catch(() => '');

                hoverCardState.template = {
                    url: req.url,
                    method: req.method || init.method || 'POST',
                    headers,
                    body
                };
                hoverCardState.lastTemplateAt = Date.now();
                console.log('[XHS筛选] 📋 已捕获 hover_card 请求模板');
            }
        } catch (e) {}

        const response = await originalFetch.apply(this, args);

        try {
            const clonedResponse = response.clone();
            const text = await clonedResponse.text();
            const url = typeof args[0] === 'string' ? args[0] : args[0].url;
            handleAPIResponse(text, url);
        } catch (e) {
            // 忽略错误
        }

        return response;
    };

    console.log('[XHS筛选] ✅ API 拦截器已启动');

    // ==================== 事件监听调试系统 ====================

    // 【调试】监听所有鼠标事件，记录真实用户操作
    let eventLog = [];
    const eventTypes = ['mouseenter', 'mouseover', 'mousemove', 'mouseleave', 'mouseout', 'click', 'focus', 'blur', 'pointerenter', 'pointerover', 'pointermove'];

    // 立即暴露到全局，确保函数可用
    window.xhsGetEventLog = function() {
        console.log('[XHS筛选] 📋 事件日志（最近50个）:');
        console.table(eventLog);
        console.log('[XHS筛选] 💡 提示：如果日志为空，请先手动悬停一个用户头像');
        return eventLog;
    };

    window.xhsClearEventLog = function() {
        eventLog = [];
        console.log('[XHS筛选] 🗑️ 事件日志已清空');
    };

    function startEventMonitoring() {
        console.log('[XHS筛选] 🔍 事件监听器已启动');
        console.log('[XHS筛选] 💡 操作步骤：');
        console.log('[XHS筛选]   1. 输入 window.xhsClearEventLog() 清空日志');
        console.log('[XHS筛选]   2. 手动悬停一个用户头像（等待卡片弹出）');
        console.log('[XHS筛选]   3. 输入 window.xhsGetEventLog() 查看事件日志');

        eventTypes.forEach(eventType => {
            document.addEventListener(eventType, function(e) {
                // 只记录用户相关元素的事件
                const target = e.target;
                const isUserElement = target.closest('a[href*="/user/"]') ||
                                     target.closest('[class*="avatar"]') ||
                                     target.closest('[class*="user"]') ||
                                     target.closest('[class*="name"]');

                if (isUserElement) {
                    const logEntry = {
                        type: eventType,
                        timestamp: Date.now(),
                        target: target.tagName + (target.className ? '.' + target.className.split(' ')[0] : ''),
                        href: target.href || target.closest('a')?.href || '',
                        clientX: e.clientX,
                        clientY: e.clientY,
                        bubbles: e.bubbles,
                        cancelable: e.cancelable,
                        relatedTarget: e.relatedTarget ? e.relatedTarget.tagName : null
                    };
                    eventLog.push(logEntry);

                    // 只保留最近50个事件
                    if (eventLog.length > 50) {
                        eventLog.shift();
                    }

                    // 实时输出到控制台（方便调试）
                    console.log(`[事件] ${eventType} on ${logEntry.target}`);
                }
            }, true);
        });
    }

    // 启动事件监听
    setTimeout(() => {
        startEventMonitoring();
    }, 1000);

    // ==================== 真实鼠标轨迹模拟系统 ====================

    // 贝塞尔曲线生成器 - 生成自然的鼠标移动轨迹
    class MousePathGenerator {
        // 生成三次贝塞尔曲线路径点
        static generateBezierPath(start, end, steps = 30) {
            const points = [];

            // 随机生成两个控制点，避免直线移动
            const cp1 = {
                x: start.x + (end.x - start.x) * (0.2 + Math.random() * 0.3),
                y: start.y + (end.y - start.y) * (Math.random() * 0.5 - 0.25)
            };
            const cp2 = {
                x: start.x + (end.x - start.x) * (0.5 + Math.random() * 0.3),
                y: start.y + (end.y - start.y) * (0.75 + Math.random() * 0.5)
            };

            // 生成贝塞尔曲线上的点
            for (let i = 0; i <= steps; i++) {
                const t = i / steps;
                const point = this.cubicBezier(t, start, cp1, cp2, end);
                points.push(point);
            }

            return points;
        }

        // 三次贝塞尔曲线公式
        static cubicBezier(t, p0, p1, p2, p3) {
            const u = 1 - t;
            const tt = t * t;
            const uu = u * u;
            const uuu = uu * u;
            const ttt = tt * t;

            return {
                x: uuu * p0.x + 3 * uu * t * p1.x + 3 * u * tt * p2.x + ttt * p3.x,
                y: uuu * p0.y + 3 * uu * t * p1.y + 3 * u * tt * p2.y + ttt * p3.y
            };
        }

        // 添加随机抖动，模拟人类手部微小颤抖
        static addJitter(point, amount = 2) {
            return {
                x: point.x + (Math.random() - 0.5) * amount,
                y: point.y + (Math.random() - 0.5) * amount
            };
        }

        // 生成变速移动的时间间隔（模拟加速-匀速-减速）
        static generateTimings(steps) {
            const timings = [];
            for (let i = 0; i < steps; i++) {
                const progress = i / steps;
                // 使用缓动函数：开始慢，中间快，结束慢
                let speed;
                if (progress < 0.3) {
                    // 加速阶段
                    speed = 15 + progress * 20;
                } else if (progress < 0.7) {
                    // 匀速阶段
                    speed = 8 + Math.random() * 4;
                } else {
                    // 减速阶段
                    speed = 15 + (1 - progress) * 20;
                }
                timings.push(speed);
            }
            return timings;
        }
    }

    // 自动化悬停控制器
    class AutoHoverController {
        constructor() {
            this.isRunning = false;
            this.targetQueue = [];  // 待处理的目标用户队列
            this.processedUsers = new Set();  // 已处理的用户ID
            this.currentTarget = null;
            this.autoScrollEnabled = true;  // 是否启用自动滚动
            this.lastScrollHeight = 0;  // 上次滚动高度
            this.scrollAttempts = 0;  // 滚动尝试次数
            this.maxScrollAttempts = 3;  // 最大滚动尝试次数（无新内容时）
        }

        // 添加目标用户到队列
        addTarget(userId, element) {
            if (this.processedUsers.has(userId)) {
                return;
            }

            // 检查是否已在队列中
            const exists = this.targetQueue.some(t => t.userId === userId);
            if (!exists) {
                this.targetQueue.push({ userId, element, addedAt: Date.now() });
                console.log(`[XHS筛选] 🎯 添加目标用户到悬停队列: ${userId} (队列长度: ${this.targetQueue.length})`);
            }
        }

        // 开始自动处理队列
        async start() {
            if (this.isRunning) {
                console.log('[XHS筛选] ⚠️ 自动悬停已在运行中');
                return;
            }

            this.isRunning = true;
            console.log('[XHS筛选] 🚀 启动自动悬停控制器');

            while (this.isRunning) {
                // 处理当前队列中的所有目标
                while (this.targetQueue.length > 0) {
                    const target = this.targetQueue.shift();
                    this.currentTarget = target;

                    try {
                        await this.processTarget(target);
                        this.processedUsers.add(target.userId);
                    } catch (error) {
                        console.error(`[XHS筛选] ❌ 处理目标失败: ${target.userId}`, error);
                    }

                    // 随机延迟 2-4 秒，模拟人类浏览行为
                    const delay = 2000 + Math.random() * 2000;
                    console.log(`[XHS筛选] ⏱️ 等待 ${Math.round(delay/1000)} 秒后处理下一个目标...`);
                    await this.sleep(delay);
                }

                // 队列处理完毕，尝试滚动加载更多内容
                if (this.autoScrollEnabled) {
                    console.log('[XHS筛选] 📜 队列已清空，尝试滚动加载更多内容...');
                    const hasNewContent = await this.scrollToLoadMore();

                    if (hasNewContent) {
                        // 有新内容加载，等待扫描完成后继续处理
                        console.log('[XHS筛选] ✅ 检测到新内容，等待扫描...');
                        await this.sleep(3000);  // 等待3秒让扫描完成

                        // 如果队列中有新目标，继续循环
                        if (this.targetQueue.length > 0) {
                            console.log(`[XHS筛选] 🔄 发现 ${this.targetQueue.length} 个新目标，继续处理...`);
                            continue;
                        }
                    } else {
                        // 没有新内容了，结束
                        console.log('[XHS筛选] 🏁 已滚动到底部，没有更多内容');
                        break;
                    }
                } else {
                    // 不启用自动滚动，直接结束
                    break;
                }

                // 如果队列仍然为空，结束循环
                if (this.targetQueue.length === 0) {
                    break;
                }
            }

            this.isRunning = false;
            this.currentTarget = null;
            console.log('[XHS筛选] ✅ 自动悬停队列处理完成');
        }

        // 滚动加载更多内容（模拟真实用户滚动）
        async scrollToLoadMore() {
            const currentHeight = document.documentElement.scrollHeight;
            const viewportHeight = window.innerHeight;
            const currentScroll = window.scrollY;

            // 检查是否有新内容加载
            if (currentHeight === this.lastScrollHeight) {
                this.scrollAttempts++;
                if (this.scrollAttempts >= this.maxScrollAttempts) {
                    console.log('[XHS筛选] ⚠️ 多次滚动未检测到新内容，可能已到底部');
                    return false;
                }
            } else {
                this.scrollAttempts = 0;  // 重置计数器
            }

            this.lastScrollHeight = currentHeight;

            // 计算需要滚动的距离（滚动到距离底部 200px 的位置，触发懒加载）
            const targetScroll = currentHeight - viewportHeight - 200;
            const scrollDistance = targetScroll - currentScroll;

            if (scrollDistance <= 0) {
                console.log('[XHS筛选] 📍 已接近底部');
                return false;
            }

            // 模拟真实用户的分段滚动
            console.log('[XHS筛选] 📜 开始模拟真实滚动...');
            const scrollSteps = Math.ceil(scrollDistance / 300);  // 每次滚动约300px

            for (let i = 0; i < scrollSteps; i++) {
                const stepDistance = Math.min(300, scrollDistance - (i * 300));
                const randomVariation = (Math.random() - 0.5) * 50;  // 随机偏移 ±25px
                const actualStep = stepDistance + randomVariation;

                // 平滑滚动一小段距离
                window.scrollBy({
                    top: actualStep,
                    behavior: 'smooth'
                });

                // 随机停顿时间（模拟人类阅读）
                const pauseTime = 300 + Math.random() * 400;  // 300-700ms
                await this.sleep(pauseTime);
            }

            console.log('[XHS筛选] 📜 滚动完成，等待新内容加载...');

            // 等待新内容加载
            await this.sleep(2000);

            // 检查是否有新内容
            const newHeight = document.documentElement.scrollHeight;
            const hasNewContent = newHeight > currentHeight;

            if (hasNewContent) {
                console.log(`[XHS筛选] ✅ 页面高度增加: ${currentHeight} -> ${newHeight}`);
            }

            return hasNewContent;
        }

        // 处理单个目标
        async processTarget(target) {
            console.log(`[XHS筛选] 🎯 开始处理目标: ${target.userId}`);

            // 查找用户头像或昵称元素
            const hoverElement = this.findHoverElement(target.element);
            if (!hoverElement) {
                console.log(`[XHS筛选] ⚠️ 未找到可悬停元素: ${target.userId}`);
                return;
            }

            // 平滑滚动到目标元素
            await this.smoothScrollToElement(hoverElement);

            // 等待滚动完成
            await this.sleep(500);

            // 模拟真实鼠标移动并悬停
            await this.simulateRealMouseHover(hoverElement);

            // 等待悬停卡片加载
            await this.sleep(1000);

            console.log(`[XHS筛选] ✅ 完成处理目标: ${target.userId}`);
        }

        // 查找可悬停的元素
        findHoverElement(container) {
            const selectors = [
                'a[href*="/user/"]',
                '.avatar',
                '[class*="avatar"]',
                '.user-name',
                '[class*="name"]',
                'img[src*="avatar"]'
            ];

            for (const selector of selectors) {
                const el = container.querySelector(selector);
                if (el) return el;
            }

            return null;
        }

        // 平滑滚动到元素
        async smoothScrollToElement(element) {
            const rect = element.getBoundingClientRect();
            const isVisible = rect.top >= 0 && rect.bottom <= window.innerHeight;

            if (isVisible) {
                console.log('[XHS筛选] 📍 元素已在可视区域');
                return;
            }

            console.log('[XHS筛选] 📜 平滑滚动到目标元素');
            element.scrollIntoView({
                behavior: 'smooth',
                block: 'center',
                inline: 'nearest'
            });

            // 等待滚动动画完成
            await this.sleep(800);
        }

        // 模拟真实鼠标移动和悬停
        async simulateRealMouseHover(element) {
            const rect = element.getBoundingClientRect();

            // 【新增】创建视觉指示器 - 高亮目标元素
            const originalOutline = element.style.outline;
            const originalBoxShadow = element.style.boxShadow;
            const originalZIndex = element.style.zIndex;
            const originalPosition = element.style.position;

            element.style.outline = '3px solid #ff2442';
            element.style.boxShadow = '0 0 20px rgba(255, 36, 66, 0.8), inset 0 0 20px rgba(255, 36, 66, 0.3)';
            element.style.zIndex = '999999';
            if (!element.style.position || element.style.position === 'static') {
                element.style.position = 'relative';
            }

            // 【新增】创建鼠标轨迹指示器
            const cursor = document.createElement('div');
            cursor.style.cssText = `
                position: fixed;
                width: 20px;
                height: 20px;
                border-radius: 50%;
                background: radial-gradient(circle, #ff2442 0%, #ff2442 40%, transparent 70%);
                border: 2px solid #fff;
                box-shadow: 0 0 10px rgba(255, 36, 66, 0.8), 0 0 20px rgba(255, 36, 66, 0.5);
                pointer-events: none;
                z-index: 9999999;
                transition: all 0.05s ease-out;
            `;
            document.body.appendChild(cursor);

            // 起点：当前鼠标位置（随机生成一个合理的起点）
            const start = {
                x: Math.random() * window.innerWidth,
                y: Math.random() * window.innerHeight
            };

            // 终点：目标元素中心（添加随机偏移）
            const end = {
                x: rect.left + rect.width / 2 + (Math.random() - 0.5) * rect.width * 0.3,
                y: rect.top + rect.height / 2 + (Math.random() - 0.5) * rect.height * 0.3
            };

            console.log(`[XHS筛选] 🖱️ 模拟鼠标移动: (${Math.round(start.x)}, ${Math.round(start.y)}) -> (${Math.round(end.x)}, ${Math.round(end.y)})`);

            // 生成贝塞尔曲线路径
            const steps = 25 + Math.floor(Math.random() * 15);  // 25-40步
            const path = MousePathGenerator.generateBezierPath(start, end, steps);
            const timings = MousePathGenerator.generateTimings(steps);

            // 沿路径移动鼠标（带视觉指示器）
            for (let i = 0; i < path.length; i++) {
                const point = MousePathGenerator.addJitter(path[i], 1.5);

                // 更新视觉指示器位置
                cursor.style.left = `${point.x - 10}px`;
                cursor.style.top = `${point.y - 10}px`;

                // 触发 mousemove 事件（移除 view 属性以避免错误）
                const event = new MouseEvent('mousemove', {
                    bubbles: true,
                    cancelable: true,
                    clientX: point.x,
                    clientY: point.y
                });
                const targetElement = document.elementFromPoint(point.x, point.y);
                if (targetElement) {
                    targetElement.dispatchEvent(event);
                }

                // 变速延迟
                if (i < path.length - 1) {
                    await this.sleep(timings[i]);
                }
            }

            // 到达目标后，触发完整的悬停事件序列
            console.log('[XHS筛选] 🎯 触发悬停事件');
            await this.triggerHoverEvents(element, end);

            // 【新增】悬停完成后，移除视觉指示器
            cursor.remove();
            element.style.outline = originalOutline;
            element.style.boxShadow = originalBoxShadow;
            element.style.zIndex = originalZIndex;
            element.style.position = originalPosition;
        }

        // 触发悬停事件序列（模拟真实用户行为）
        async triggerHoverEvents(element, position) {
            // 【关键修复】根据真实用户行为日志，需要同时触发 pointer 和 mouse 事件
            // 事件顺序：pointerover -> pointerenter -> mouseover -> mouseenter

            // 1. 先在父容器上触发事件（模拟鼠标从外部进入）
            const parentElement = element.closest('.comment-item');
            if (parentElement) {
                const parentEvents = [
                    { type: 'pointerover', constructor: PointerEvent },
                    { type: 'pointerenter', constructor: PointerEvent },
                    { type: 'mouseover', constructor: MouseEvent },
                    { type: 'mouseenter', constructor: MouseEvent }
                ];

                for (const { type, constructor } of parentEvents) {
                    const event = new constructor(type, {
                        bubbles: type.includes('over') || type.includes('move'),
                        cancelable: true,
                        clientX: position.x,
                        clientY: position.y,
                        pointerId: 1,
                        pointerType: 'mouse',
                        isPrimary: true
                    });
                    parentElement.dispatchEvent(event);
                    await this.sleep(10);
                }
            }

            // 2. 在目标元素（头像）上触发完整事件序列
            const eventSequence = [
                { type: 'pointerover', constructor: PointerEvent },
                { type: 'pointerenter', constructor: PointerEvent },
                { type: 'mouseover', constructor: MouseEvent },
                { type: 'mouseenter', constructor: MouseEvent }
            ];

            for (const { type, constructor } of eventSequence) {
                const event = new constructor(type, {
                    bubbles: type.includes('over') || type.includes('move'),
                    cancelable: true,
                    clientX: position.x,
                    clientY: position.y,
                    pointerId: 1,
                    pointerType: 'mouse',
                    isPrimary: true
                });
                element.dispatchEvent(event);
                await this.sleep(30);
            }

            // 3. 持续触发移动事件（模拟真实用户的微小抖动）
            const moveCount = 15 + Math.floor(Math.random() * 10); // 15-25次移动
            for (let i = 0; i < moveCount; i++) {
                const jitter = {
                    x: position.x + (Math.random() - 0.5) * 3,
                    y: position.y + (Math.random() - 0.5) * 3
                };

                // pointer 和 mouse 移动事件都要触发
                const pointerMoveEvent = new PointerEvent('pointermove', {
                    bubbles: true,
                    cancelable: true,
                    clientX: jitter.x,
                    clientY: jitter.y,
                    pointerId: 1,
                    pointerType: 'mouse',
                    isPrimary: true
                });
                element.dispatchEvent(pointerMoveEvent);

                const mouseMoveEvent = new MouseEvent('mousemove', {
                    bubbles: true,
                    cancelable: true,
                    clientX: jitter.x,
                    clientY: jitter.y
                });
                element.dispatchEvent(mouseMoveEvent);

                await this.sleep(50 + Math.random() * 50); // 50-100ms间隔
            }

            // 4. 模拟人类的"停留观察"行为（延长悬停时间）
            const hoverDuration = 2000 + Math.random() * 1000;  // 2-3秒
            console.log(`[XHS筛选] ⏱️ 悬停停留 ${Math.round(hoverDuration)} 毫秒`);
            await this.sleep(hoverDuration);
        }

        // 停止自动处理
        stop() {
            this.isRunning = false;
            console.log('[XHS筛选] 🛑 停止自动悬停控制器');
        }

        // 工具函数：延迟
        sleep(ms) {
            return new Promise(resolve => setTimeout(resolve, ms));
        }
    }

    // 创建全局悬停控制器实例
    const autoHoverController = new AutoHoverController();

    // ==================== 原有脚本逻辑 ====================

    const CONFIG_KEY = 'xhs_user_filter_config';
    const defaultConfig = {
        keywords: ['挣钱', '副业', '兼职', '赚钱', '接单'],
        enabled: true,
        autoJumpToHome: false,
        autoHoverEnabled: true  // 【新增】是否启用自动悬停功能
    };

    function getConfig() {
        const saved = GM_getValue(CONFIG_KEY);
        const config = saved ? JSON.parse(saved) : defaultConfig;
        // 确保 autoHoverEnabled 属性存在
        if (config.autoHoverEnabled === undefined) {
            config.autoHoverEnabled = true;
        }
        return config;
    }

    function saveConfig(config) {
        GM_setValue(CONFIG_KEY, JSON.stringify(config));
    }

    GM_addStyle(`
        #xhs-filter-panel {
            position: fixed;
            top: 50%;
            left: 50%;
            transform: translate(-50%, -50%);
            width: 500px;
            max-height: 80vh;
            background: white;
            border-radius: 12px;
            box-shadow: 0 4px 20px rgba(0,0,0,0.3);
            z-index: 999999;
            display: none;
        }
        #xhs-filter-panel.show { display: block; }
        .xhs-panel-header {
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            color: white;
            padding: 20px;
            font-size: 18px;
            font-weight: bold;
            display: flex;
            justify-content: space-between;
            align-items: center;
        }
        .xhs-panel-close {
            cursor: pointer;
            font-size: 24px;
            opacity: 0.8;
        }
        .xhs-panel-close:hover { opacity: 1; }
        .xhs-panel-body {
            padding: 20px;
            max-height: calc(80vh - 140px);
            overflow-y: auto;
        }
        .xhs-form-group { margin-bottom: 20px; }
        .xhs-form-label {
            display: block;
            margin-bottom: 8px;
            font-weight: 600;
            color: #333;
        }
        .xhs-form-input {
            width: 100%;
            padding: 10px;
            border: 1px solid #ddd;
            border-radius: 6px;
            font-size: 14px;
            box-sizing: border-box;
        }
        .xhs-form-input:focus {
            outline: none;
            border-color: #667eea;
        }
        .xhs-form-textarea {
            min-height: 80px;
            resize: vertical;
        }
        .xhs-form-hint {
            font-size: 12px;
            color: #666;
            margin-top: 4px;
        }
        .xhs-form-row { display: flex; gap: 10px; }
        .xhs-form-row .xhs-form-group { flex: 1; }
        .xhs-panel-footer {
            padding: 15px 20px;
            border-top: 1px solid #eee;
            display: flex;
            gap: 10px;
            justify-content: flex-end;
        }
        .xhs-btn {
            padding: 10px 20px;
            border: none;
            border-radius: 6px;
            cursor: pointer;
            font-size: 14px;
            font-weight: 600;
            transition: all 0.3s;
        }
        .xhs-btn-primary {
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            color: white;
        }
        .xhs-btn-primary:hover {
            transform: translateY(-2px);
            box-shadow: 0 4px 12px rgba(102, 126, 234, 0.4);
        }
        .xhs-btn-secondary {
            background: #f5f5f5;
            color: #333;
        }
        .xhs-btn-secondary:hover { background: #e0e0e0; }
        .xhs-matched-user {
            background: linear-gradient(90deg, rgba(102, 126, 234, 0.1) 0%, rgba(118, 75, 162, 0.1) 100%) !important;
            border-left: 3px solid #667eea !important;
            padding-left: 8px !important;
        }
        .xhs-match-badge {
            display: inline-block;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            color: white;
            padding: 2px 8px;
            border-radius: 12px;
            font-size: 11px;
            margin-left: 8px;
            font-weight: bold;
        }
        #xhs-float-btn {
            position: fixed;
            bottom: 100px;
            right: 30px;
            width: 60px;
            height: 60px;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            border-radius: 50%;
            box-shadow: 0 4px 12px rgba(0,0,0,0.3);
            cursor: pointer;
            z-index: 999998;
            display: flex;
            align-items: center;
            justify-content: center;
            color: white;
            font-size: 24px;
            transition: all 0.3s;
        }
        #xhs-float-btn:hover {
            transform: scale(1.1);
            box-shadow: 0 6px 16px rgba(0,0,0,0.4);
        }
        #xhs-stats-panel {
            position: fixed;
            bottom: 170px;
            right: 30px;
            background: white;
            padding: 15px 20px;
            border-radius: 12px;
            box-shadow: 0 4px 12px rgba(0,0,0,0.2);
            z-index: 999998;
            min-width: 200px;
        }
        .xhs-stats-item {
            display: flex;
            justify-content: space-between;
            margin-bottom: 8px;
            font-size: 14px;
        }
        .xhs-stats-label { color: #666; }
        .xhs-stats-value {
            font-weight: bold;
            color: #667eea;
        }
        .xhs-export-btn {
            width: 100%;
            margin-top: 10px;
        }
        .xhs-checkbox-group {
            display: flex;
            align-items: center;
            gap: 8px;
        }
        .xhs-checkbox {
            width: 18px;
            height: 18px;
            cursor: pointer;
            accent-color: #667eea;
            flex-shrink: 0;
            -webkit-appearance: checkbox;
            appearance: checkbox;
            border: 2px solid #667eea;
            border-radius: 3px;
        }
        .xhs-checkbox:checked {
            background-color: #667eea;
        }
    `);

    const matchedUsers = new Map();
    let scannedCount = 0;
    let userIdCounter = 0;
    const processedElements = new Set();

    // 数字解析函数
    function parseNumber(text) {
        if (!text) return 0;
        text = text.toString().trim().replace(/[,，\s]/g, '');

        const match = text.match(/([\d.]+)([万wWkK千]?)/);
        if (!match) return 0;

        let num = parseFloat(match[1]);
        const unit = match[2].toLowerCase();

        if (unit === '万' || unit === 'w') {
            num *= 10000;
        } else if (unit === 'k') {
            num *= 1000;
        } else if (unit === '千') {
            num *= 1000;
        }

        return Math.floor(num);
    }

    // 防抖函数
    function debounce(func, wait) {
        let timeout;
        return function executedFunction(...args) {
            const later = () => {
                clearTimeout(timeout);
                func(...args);
            };
            clearTimeout(timeout);
            timeout = setTimeout(later, wait);
        };
    }

    function createConfigPanel() {
        const config = getConfig();
        const panel = document.createElement('div');
        panel.id = 'xhs-filter-panel';
        panel.innerHTML = `
            <div class="xhs-panel-header">
                <span>用户筛选配置</span>
                <span class="xhs-panel-close">×</span>
            </div>
            <div class="xhs-panel-body">
                <div class="xhs-form-group">
                    <label class="xhs-form-label">筛选关键词</label>
                    <textarea class="xhs-form-input xhs-form-textarea"
id="xhs-keywords">${config.keywords.join('\n')}</textarea>
                    <div class="xhs-form-hint">每行一个关键词，匹配评论内容中包含关键词的用户</div>
                </div>
                <div class="xhs-form-group">
                    <div class="xhs-checkbox-group">
                        <input type="checkbox" class="xhs-checkbox" id="xhs-auto-jump" ${config.autoJumpToHome ? 'checked' : ''}>
                        <label class="xhs-form-label" style="margin: 0;">启动时自动跳转到首页</label>
                    </div>
                </div>
                <div class="xhs-form-group">
                    <div class="xhs-checkbox-group">
                        <input type="checkbox" class="xhs-checkbox" id="xhs-auto-hover" ${config.autoHoverEnabled ? 'checked' : ''}>
                        <label class="xhs-form-label" style="margin: 0;">启用自动悬停获取详细数据</label>
                    </div>
                    <div class="xhs-form-hint">自动模拟鼠标悬停，获取用户粉丝数和获赞数</div>
                </div>
            </div>
            <div class="xhs-panel-footer">
                <button class="xhs-btn xhs-btn-secondary" id="xhs-cancel-btn">取消</button>
                <button class="xhs-btn xhs-btn-primary" id="xhs-save-btn">保存并开始筛选</button>
            </div>
        `;
        document.body.appendChild(panel);

        panel.querySelector('.xhs-panel-close').addEventListener('click', () => panel.classList.remove('show'));
        panel.querySelector('#xhs-cancel-btn').addEventListener('click', () => panel.classList.remove('show'));
        panel.querySelector('#xhs-save-btn').addEventListener('click', () => {
            const keywords = panel.querySelector('#xhs-keywords').value.split('\n').map(k => k.trim()).filter(k => k);
            const newConfig = {
                keywords,
                autoJumpToHome: panel.querySelector('#xhs-auto-jump').checked,
                autoHoverEnabled: panel.querySelector('#xhs-auto-hover').checked,
                enabled: true
            };
            saveConfig(newConfig);
            panel.classList.remove('show');
            matchedUsers.clear();
            scannedCount = 0;
            userIdCounter = 0;
            scanPage();
            alert('配置已保存！');
        });
    }

    function createFloatButton() {
        const btn = document.createElement('div');
        btn.id = 'xhs-float-btn';
        btn.innerHTML = '⚙️';
        btn.title = '打开筛选配置';
        btn.addEventListener('click', () => {
            document.getElementById('xhs-filter-panel').classList.add('show');
        });
        document.body.appendChild(btn);
    }

    function createStatsPanel() {
        const panel = document.createElement('div');
        panel.id = 'xhs-stats-panel';
        panel.innerHTML = `
            <div class="xhs-stats-item">
                <span class="xhs-stats-label">已扫描:</span>
                <span class="xhs-stats-value" id="xhs-scanned-count">0</span>
            </div>
            <div class="xhs-stats-item">
                <span class="xhs-stats-label">符合条件:</span>
                <span class="xhs-stats-value" id="xhs-matched-count">0</span>
            </div>
            <button class="xhs-btn xhs-btn-primary xhs-export-btn" id="xhs-export-btn">导出用户列表</button>
        `;
        document.body.appendChild(panel);
        panel.querySelector('#xhs-export-btn').addEventListener('click', exportUsers);
    }

    function updateStats() {
        const scannedEl = document.getElementById('xhs-scanned-count');
        const matchedEl = document.getElementById('xhs-matched-count');
        if (scannedEl) scannedEl.textContent = scannedCount;
        if (matchedEl) matchedEl.textContent = matchedUsers.size;
    }

    // 检查关键词匹配（唯一的筛选条件）
    function checkKeywordMatch(userInfo, config) {
        if (!config.keywords || config.keywords.length === 0) {
            return true; // 没有关键词限制，全部通过
        }
        // 优先匹配评论内容，其次才是个人简介和昵称
        const textToMatch = [userInfo.commentContent, userInfo.nickname, userInfo.desc, userInfo.recentNotes].join(' ').toLowerCase();
        return config.keywords.some(keyword => textToMatch.includes(keyword.toLowerCase()));
    }


    function scanPage() {
        const config = getConfig();
        if (!config.enabled) return;

        const userSelectors = ['.user-item-box', '.user-info', '.user-name-box', '[class*="user"]', '[class*="User"]',
 '.comment-item', '[class*="comment"]', '[class*="Comment"]'];
        let userElements = [];
        for (const selector of userSelectors) {
            const elements = document.querySelectorAll(selector);
            if (elements.length > 0) {
                userElements = userElements.concat(Array.from(elements));
            }
        }

        userElements = userElements.filter((el, index, self) => self.indexOf(el) === index);

        console.log(`[XHS筛选] 找到 ${userElements.length} 个可能的用户元素`);

        const MAX_PROCESS_PER_SCAN = 50;
        let processedCount = 0;

        userElements.forEach(element => {
            if (element.dataset.xhsProcessed) return;
            if (processedCount >= MAX_PROCESS_PER_SCAN) return;

            element.dataset.xhsProcessed = 'true';
            scannedCount++;
            processedCount++;

            extractUserInfo(element).then(async userInfo => {
                if (userInfo) {
                    if (matchedUsers.has(userInfo.userId)) {
                        return;
                    }

                    // 【优化】先检查关键词，不匹配直接跳过，避免浪费资源
                    const keywordMatched = checkKeywordMatch(userInfo, config);

                    if (!keywordMatched) {
                        // 关键词不匹配，直接跳过，不输出日志（减少噪音）
                        return;
                    }

                    // 关键词匹配成功，继续处理
                    console.log(`[XHS筛选] 🔍 关键词匹配成功: ${userInfo.nickname}`);

                    // 检查缓存中是否有详细数据
                    const cachedData = userDataCache.get(userInfo.userId);
                    const hasDetailData = cachedData && cachedData.followers !== undefined && cachedData.followers > 0;

                    if (hasDetailData) {
                        // 已有详细数据，直接标记为目标用户
                        userInfo.followers = cachedData.followers;
                        userInfo.noteCount = cachedData.noteCount || 0;
                        userInfo.likes = cachedData.likes || 0;

                        matchedUsers.set(userInfo.userId, userInfo);
                        highlightElement(element, userInfo);
                        console.log(`[XHS筛选] ✅ 目标用户（已有数据）: ${userInfo.nickname}, 粉丝: ${userInfo.followers}, 获赞: ${userInfo.likes}`);
                    } else {
                        // 没有详细数据，先标记为目标用户
                        matchedUsers.set(userInfo.userId, userInfo);
                        highlightElement(element, userInfo);
                        console.log(`[XHS筛选] 🎯 目标用户（待获取数据）: ${userInfo.nickname}`);

                        // 如果启用了自动悬停，添加到悬停队列
                        if (config.autoHoverEnabled) {
                            autoHoverController.addTarget(userInfo.userId, element);

                            // 如果控制器未运行，启动它
                            if (!autoHoverController.isRunning) {
                                setTimeout(() => {
                                    autoHoverController.start().catch(err => {
                                        console.error('[XHS筛选] 自动悬停控制器错误:', err);
                                    });
                                }, 1000);
                            }
                        }
                    }
                    updateStats();
                }
            }).catch(error => {
                console.error('[XHS筛选] 处理用户信息失败:', error);
            });
        });
    }

    const debouncedScanPage = debounce(scanPage, 500);

    async function extractUserInfo(element) {
        try {
            const nicknameSelectors = ['.user-name', '.nickname', '[class*="name"]', '[class*="Name"]',
'a[href*="/user/"]'];
            let nickname = '';
            let userLink = '';

            for (const selector of nicknameSelectors) {
                const el = element.querySelector(selector);
                if (el) {
                    const clonedEl = el.cloneNode(true);
                    const badges = clonedEl.querySelectorAll('.xhs-match-badge');
                    badges.forEach(badge => badge.remove());
                    nickname = clonedEl.textContent.trim();
                    userLink = el.href || '';
                    if (nickname) break;
                }
            }

            if (!nickname) {
                const textContent = element.textContent.trim();
                if (textContent.length > 0 && textContent.length < 50) {
                    nickname = textContent.split('\n')[0].trim();
                }
            }

            if (!nickname) return null;

            let userId = '';
            if (userLink) {
                // 尝试多种格式提取用户ID
                const profileMatch = userLink.match(/user\/profile\/([a-zA-Z0-9_-]+)/);
                const userMatch = userLink.match(/\/user\/([a-zA-Z0-9_-]+)/);
                const atMatch = userLink.match(/@([a-zA-Z0-9_-]+)/);

                if (profileMatch) {
                    userId = profileMatch[1];
                } else if (userMatch && userMatch[1] !== 'profile') {
                    userId = userMatch[1];
                } else if (atMatch) {
                    userId = atMatch[1];
                }

                // 保留原始链接（包含重要的安全参数如 xsec_token）
                // 不重新构造链接，因为小红书需要这些参数来验证请求
            }

            if (!userId) {
                userId = `user_${userIdCounter++}_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
            }

            const descSelectors = ['.user-desc', '[class*="desc"]', '[class*="Desc"]'];
            let desc = '';
            for (const selector of descSelectors) {
                const el = element.querySelector(selector);
                if (el) {
                    desc = el.textContent.trim();
                    break;
                }
            }

            // 先从当前元素提取基本数据（不调用主页链接）
            let followers = 0;
            let noteCount = 0;
            let lastPostDate = null;

            // 尝试从当前元素提取粉丝数
            {
                const followerSelectors = [
                    '[class*="fans"]', '[class*="follower"]', '[class*="Fans"]', '[class*="Follower"]',
                    '.count', '[class*="count"]', '[class*="Count"]'
                ];

                for (const selector of followerSelectors) {
                    const elements = element.querySelectorAll(selector);
                    for (const el of elements) {
                        const text = el.textContent.trim();
                        if (text.match(/粉丝|关注者|followers?|fans/i)) {
                            const numberMatch = text.match(/([\d.]+[万wWkK千]?)/);
                            if (numberMatch) {
                                followers = parseNumber(numberMatch[1]);
                                break;
                            }
                        }
                    }
                    if (followers > 0) break;
                }

                if (followers === 0) {
                    const fullText = element.textContent;
                    const followerPattern = /(?:粉丝|关注者|followers?|fans)[:\s]*([\d.]+[万wWkK千]?)/i;
                    const match = fullText.match(followerPattern);
                    if (match) {
                        followers = parseNumber(match[1]);
                    }
                }
            }

            if (noteCount === 0) {
                const noteSelectors = [
                    '[class*="note"]', '[class*="Note"]', '[class*="post"]', '[class*="Post"]',
                    '.count', '[class*="count"]'
                ];

                for (const selector of noteSelectors) {
                    const elements = element.querySelectorAll(selector);
                    for (const el of elements) {
                        const text = el.textContent.trim();
                        if (text.match(/笔记|作品|posts?|notes?/i)) {
                            const numberMatch = text.match(/([\d.]+[万wWkK千]?)/);
                            if (numberMatch) {
                                noteCount = parseNumber(numberMatch[1]);
                                break;
                            }
                        }
                    }
                    if (noteCount > 0) break;
                }

                if (noteCount === 0) {
                    const fullText = element.textContent;
                    const notePattern = /(?:笔记|作品|posts?|notes?)[:\s]*([\d.]+[万wWkK千]?)/i;
                    const match = fullText.match(notePattern);
                    if (match) {
                        noteCount = parseNumber(match[1]);
                    }
                }
            }

            // 【修改】只使用 API 缓存数据，完全忽略 DOM 数据（不准确）
            const cachedData = userDataCache.get(userId);
            if (cachedData && cachedData.followers !== undefined && cachedData.followers > 0) {
                // 只返回有效的 API 缓存数据
                console.log(`[XHS筛选] 💾 使用缓存数据: ${cachedData.nickname} (粉丝: ${cachedData.followers}, 笔记: ${cachedData.noteCount})`);
                return {
                    userId: cachedData.userId || userId,
                    nickname: cachedData.nickname || nickname,
                    userLink: userLink || cachedData.raw?.url || '',
                    desc: cachedData.desc || desc,
                    followers: cachedData.followers,
                    noteCount: cachedData.noteCount || 0,
                    likes: cachedData.likes || 0,
                    lastPostDate: lastPostDate,
                    recentNotes: element.textContent,
                    timestamp: Date.now(),
                    fromCache: true
                };
            }

            // 如果缓存中没有有效数据，返回基本信息（不包含不准确的 DOM 粉丝数）
            console.log(`[XHS筛选] 📄 返回基本信息: ${nickname} (等待 API 数据)`);
            return {
                userId,
                nickname,
                userLink,
                desc,
                followers: 0,  // 不使用 DOM 提取的不准确数据
                noteCount: 0,  // 不使用 DOM 提取的不准确数据
                lastPostDate,
                recentNotes: element.textContent,
                timestamp: Date.now(),
                fromCache: false
            };
        } catch (error) {
            console.error('[XHS筛选] 提取用户信息失败:', error);
            return null;
        }
    }

    function highlightElement(element, userInfo) {
        element.classList.add('xhs-matched-user');
        const badge = document.createElement('span');
        badge.className = 'xhs-match-badge';
        badge.textContent = '✓ 目标用户';
        const nameElement = element.querySelector('.user-name, .nickname, [class*="name"]');
        if (nameElement && !nameElement.querySelector('.xhs-match-badge')) {
            nameElement.appendChild(badge);
        }
    }

    function exportUsers() {
        if (matchedUsers.size === 0) {
            alert('暂无符合条件的用户');
            return;
        }
        const users = Array.from(matchedUsers.values());
        const csvHeader = '用户ID,昵称,主页链接,粉丝数,笔记数,获赞数,简介,发现时间\n';
        const csvRows = users.map(user => {
            return [
                user.userId,
                user.nickname,
                user.userLink,
                user.followers || '待获取',
                user.noteCount || '待获取',
                user.likes || '待获取',
                user.desc.replace(/,/g, '，'),
                new Date(user.timestamp).toLocaleString('zh-CN')
            ].join(',');
        }).join('\n');
        const csv = csvHeader + csvRows;
        const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `小红书用户列表_${new Date().toISOString().slice(0,10)}.csv`;
        link.click();
        console.log(`[XHS筛选] 已导出 ${users.length} 个用户`);
    }

    const observer = new MutationObserver(() => debouncedScanPage());

    function init() {
        console.log('[XHS筛选] 脚本已启动');

        const config = getConfig();
        if (config.autoJumpToHome && !window.location.href.includes('/explore')) {
            console.log('[XHS筛选] 自动跳转到首页');
            window.location.href = 'https://www.xiaohongshu.com/explore';
            return;
        }

        createConfigPanel();
        createFloatButton();
        createStatsPanel();

        setTimeout(() => {
            scanPage();
            observer.observe(document.body, { childList: true, subtree: true });
            console.log('[XHS筛选] 开始监听页面变化');
            // 【新增】初始化时自动触发 hover 以捕获模板
            void ensureHoverCardTemplate('init');
        }, 2000);

        GM_registerMenuCommand('打开筛选配置', () => {
            document.getElementById('xhs-filter-panel').classList.add('show');
        });
        GM_registerMenuCommand('导出用户列表', exportUsers);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();

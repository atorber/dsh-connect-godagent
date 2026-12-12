/**
 * dsh-connect-godagent · 客户端设置页（参考 dsh-connect-workbuddy 的 settings.section 范式）。
 *
 * 宿主协议：
 *  - client 入口是 `window.__ModuleLoader__.load({ id: <包名>, factory })` 形式的 Lazy-CJS 工厂，
 *    其中 id 必须等于 package.json 的 name（宿主按包名校验是否注册），与 loader 条目 id 无关；
 *  - package.json 需要 `dsh.client: { platform: 'web', inject: [...] }` 与 `exports['./client']`；
 *  - 设置面板导航与图标经 `ctx.slots.inject('settings.section' / 'settings.section.icon')` 注册；
 *  - 配置读写走 `configForms` 服务，账号登录/扫码/目录刷新走宿主挂载的 `/plugins/dsh-connect-godagent/*` 路由；
 *  - 分组目录：`GET https://gptgod.online/api/god-agent/groups` 公开且 CORS 全开。
 */
window.__ModuleLoader__.load({
	id: '@dsh-pro/dsh-connect-godagent',
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;

		const react = require('react');
		const { useState, useEffect, useMemo, useCallback } = react;

		const PLUGIN_ID = 'dsh-connect-godagent';
		const GROUPS_URL = 'https://gptgod.online/api/god-agent/groups';
		const STATUS_URL = '/plugins/dsh-connect-godagent/status';
		const LOGIN_URL = '/plugins/dsh-connect-godagent/auth/login';
		const QR_URL = '/plugins/dsh-connect-godagent/auth/qr';
		const LOGOUT_URL = '/plugins/dsh-connect-godagent/auth/logout';
		const REFRESH_URL = '/plugins/dsh-connect-godagent/catalog/refresh';

		//#region 轻量内联样式（跟随主题变量，缺省回落暗色值）
		const S = {
			page: { display: 'flex', flexDirection: 'column', gap: 14, padding: 0, minHeight: 0 },
			head: {
				display: 'grid', gridTemplateColumns: 'auto minmax(0,1fr)', columnGap: 10, rowGap: 2,
				alignItems: 'center', background: 'var(--dsw-alias-bg-layer-1,#17181b)',
				borderRadius: 12, padding: '10px 12px',
			},
			title: { fontSize: 15, lineHeight: '22px', fontWeight: 600, color: 'var(--dsw-alias-label-primary,#e8e9ed)' },
			desc: { gridColumn: '1/-1', fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary,#b8bcc4)' },
			card: {
				display: 'flex', flexDirection: 'column', gap: 12,
				background: 'var(--dsw-alias-bg-layer-1,#17181b)', borderRadius: 12, padding: '12px 14px',
			},
			fieldTitle: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary,#e8e9ed)', margin: 0 },
			hint: { fontSize: 11, lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary,#8a8f98)', margin: '2px 0 0' },
			input: {
				font: 'inherit', fontSize: 12, lineHeight: '20px', width: '100%', boxSizing: 'border-box',
				fontFamily: 'ui-monospace,SFMono-Regular,Menlo,Consolas,monospace', padding: '5px 8px', borderRadius: 6,
				color: 'var(--dsw-alias-label-primary,#e8e9ed)', background: 'var(--dsw-alias-bg-l1,transparent)',
				border: '1px solid var(--dsw-alias-border-l2,#3a3d45)',
			},
			textarea: {
				font: 'inherit', fontSize: 12, lineHeight: '18px', width: '100%', boxSizing: 'border-box',
				fontFamily: 'ui-monospace,SFMono-Regular,Menlo,Consolas,monospace', padding: '6px 8px', borderRadius: 6,
				minHeight: 52, resize: 'vertical', color: 'var(--dsw-alias-label-primary,#e8e9ed)',
				background: 'var(--dsw-alias-bg-l1,transparent)', border: '1px solid var(--dsw-alias-border-l2,#3a3d45)',
			},
			row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12, color: 'var(--dsw-alias-label-primary,#e8e9ed)' },
			check: { accentColor: 'var(--dsw-alias-brand-primary,#5686fe)', width: 14, height: 14, flex: 'none', cursor: 'pointer' },
			groupList: { display: 'flex', flexDirection: 'column', gap: 2, marginTop: 6 },
			groupRow: {
				display: 'flex', alignItems: 'center', gap: 8, padding: '4px 6px', borderRadius: 6,
				fontSize: 12, cursor: 'pointer', color: 'var(--dsw-alias-label-primary,#e8e9ed)',
			},
			groupRowHover: { background: 'var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))' },
			badge: {
				flex: 'none', fontSize: 10, lineHeight: '14px', padding: '0 6px', borderRadius: 999,
				background: 'var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.16))',
				color: 'var(--dsw-alias-label-secondary,#b8bcc4)',
			},
			badgeBrand: {
				flex: 'none', fontSize: 10, lineHeight: '16px', padding: '1px 8px', borderRadius: 999,
				background: 'rgba(86,134,254,.18)', color: '#84a8ff', fontWeight: 600,
			},
			badgeWarn: {
				flex: 'none', fontSize: 10, lineHeight: '16px', padding: '1px 8px', borderRadius: 999,
				background: 'rgba(229,105,122,.16)', color: '#e5697a', fontWeight: 600,
			},
			groupName: { color: 'var(--dsw-alias-label-secondary,#b8bcc4)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
			button: {
				alignSelf: 'flex-start', appearance: 'none', border: 0, cursor: 'pointer',
				font: 'inherit', fontSize: 12, fontWeight: 600, lineHeight: '24px', padding: '2px 14px', borderRadius: 8,
				background: 'var(--dsw-alias-brand-primary,#5686fe)', color: 'var(--dsw-alias-brand-label,#fff)',
			},
			buttonSecondary: {
				alignSelf: 'flex-start', appearance: 'none', cursor: 'pointer',
				font: 'inherit', fontSize: 12, fontWeight: 500, lineHeight: '22px', padding: '2px 12px', borderRadius: 8,
				background: 'transparent', color: 'var(--dsw-alias-label-primary,#e8e9ed)',
				border: '1px solid var(--dsw-alias-border-l2,#3a3d45)', textDecoration: 'none', display: 'inline-block',
			},
			tabActive: {
				alignSelf: 'flex-start', appearance: 'none', cursor: 'pointer',
				font: 'inherit', fontSize: 12, fontWeight: 600, lineHeight: '22px', padding: '2px 12px', borderRadius: 8,
				background: 'rgba(86,134,254,.18)', color: '#84a8ff', border: '1px solid rgba(86,134,254,.45)',
			},
			buttonDisabled: { opacity: 0.55, cursor: 'default' },
			status: { fontSize: 11, lineHeight: '16px', color: 'var(--dsw-alias-label-secondary,#b8bcc4)' },
			statusError: { color: '#e5697a' },
			navIcon: { borderRadius: 4, display: 'block' },
			subPanel: {
				display: 'flex', flexDirection: 'column', gap: 10, padding: '10px 12px', borderRadius: 10,
				border: '1px solid var(--dsw-alias-border-l2,#3a3d45)',
				background: 'var(--dsw-alias-bg-l1,rgba(0,0,0,.14))',
			},
			qrWrap: {
				display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap',
			},
			qrBox: {
				width: 168, height: 168, borderRadius: 10, background: '#ffffff', padding: 6, boxSizing: 'border-box',
				display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 'none',
			},
			shortCode: {
				fontFamily: 'ui-monospace,SFMono-Regular,Menlo,Consolas,monospace',
				fontSize: 15, fontWeight: 700, letterSpacing: '0.1em',
				color: 'var(--dsw-alias-label-primary,#e8e9ed)',
			},
		};
		//#endregion

		//#region URL 与请求辅助

		function pluginUrl(path) {
			const base = typeof globalThis.document !== 'undefined' ? globalThis.document?.baseURI : undefined;
			if (base) {
				try {
					const u = new URL(String(path).replace(/^\/+/, ''), base);
					return u.pathname + u.search;
				} catch {}
			}
			return path;
		}

		async function fetchJson(path, { method = 'GET', body } = {}) {
			const headers = { accept: 'application/json' };
			if (body !== undefined) headers['Content-Type'] = 'application/json';
			const response = await fetch(path, {
				method,
				headers,
				...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			});
			const data = await response.json().catch(() => ({}));
			return { ok: response.ok, status: response.status, body: data };
		}

		function isPluginStatusPayload(data) {
			return Boolean(data && data.ok === true && typeof data.authMode === 'string');
		}

		/** 分组目录（公开接口，CORS 全开） */
		async function fetchGroups() {
			const ctrl = typeof AbortController === 'function' ? new AbortController() : undefined;
			const timer = ctrl ? setTimeout(() => ctrl.abort(), 15000) : undefined;
			try {
				const response = await fetch(GROUPS_URL, { headers: { accept: 'application/json' }, signal: ctrl?.signal });
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
				const body = await response.json();
				if (body?.code !== 0 || !Array.isArray(body?.data)) throw new Error(body?.msg || '响应格式不符');
				return body.data;
			} finally {
				if (timer) clearTimeout(timer);
			}
		}

		const AUTH_MODE_LABELS = {
			standalone: '已独立登录',
			'app-fallback': '复用本机 God Agent（自动回退）',
			apikey: '纯 API Key 模式',
			none: '未登录',
		};
		//#endregion

		//#region 设置卡片
		/** 与 workbuddy 的 WorkBuddyCard 相同的 props 约定：inject 返回 { settingsScope, settingsMirror, surface }。 */
		function GodAgentSettingsCard({ settingsScope, settingsMirror }) {
			const [snapshot, setSnapshot] = useState(() => settingsScope?.getSnapshot?.());
			const [mirrorSnap, setMirrorSnap] = useState(() => settingsMirror?.getSnapshot?.());
			/** 本地草稿：undefined = 未编辑（跟随服务端值）。字段级编辑后切到草稿值。 */
			const [draft, setDraft] = useState(undefined);
			const [groups, setGroups] = useState(undefined); // undefined=加载中, []=失败/空
			const [groupError, setGroupError] = useState('');
			const [busy, setBusy] = useState(false);
			const [retrying, setRetrying] = useState(false);
			const [slow, setSlow] = useState(false);
			const [note, setNote] = useState(''); // 保存结果 { ok, text }
			const [hoverRow, setHoverRow] = useState('');
			const [expandedGroup, setExpandedGroup] = useState('');
			const [modelFilter, setModelFilter] = useState('');

			// 账号与登录面板状态
			const [pluginStatus, setPluginStatus] = useState(undefined);
			const [statusBusy, setStatusBusy] = useState(false);
			const [showLogin, setShowLogin] = useState(false);
			const [loginTab, setLoginTab] = useState('qr'); // 'qr' | 'password'
			const [qrSession, setQrSession] = useState(null);
			const [qrBusy, setQrBusy] = useState(false);
			const [loginEmail, setLoginEmail] = useState('');
			const [loginPassword, setLoginPassword] = useState('');
			const [loginBusy, setLoginBusy] = useState(false);
			const [loginError, setLoginError] = useState('');
			const [authNote, setAuthNote] = useState(null);

			useEffect(() => {
				setSnapshot(settingsScope?.getSnapshot?.());
				return settingsScope?.subscribe?.(() => {
					setSnapshot(settingsScope.getSnapshot());
					setDraft(undefined);
				});
			}, [settingsScope]);

			useEffect(() => {
				setMirrorSnap(settingsMirror?.getSnapshot?.());
				return settingsMirror?.subscribe?.(() => {
					setMirrorSnap(settingsMirror.getSnapshot());
				});
			}, [settingsMirror]);

			const ready = snapshot?.status === 'ready' && snapshot.value && typeof snapshot.value === 'object';
			const server = ready ? snapshot.value : {};

			const retryDescribe = useCallback(() => {
				if (!settingsMirror?.ensure) {
					if (typeof window !== 'undefined' && window.location?.reload) window.location.reload();
					return;
				}
				setRetrying(true);
				Promise.resolve()
					.then(() => settingsMirror.ensure())
					.catch((error) => console.warn('[dsh-connect-godagent] settings.describe 重试失败:', error))
					.finally(() => setRetrying(false));
			}, [settingsMirror]);

			useEffect(() => {
				if (ready) {
					setSlow(false);
					setRetrying(false);
					return undefined;
				}
				const timers = [1500, 4000, 8000].map((delay) => setTimeout(() => {
					if (settingsMirror?.getSnapshot?.()?.status === 'idle') {
						Promise.resolve().then(() => settingsMirror.ensure?.()).catch(() => {});
					}
				}, delay));
				const slowTimer = setTimeout(() => setSlow(true), 10000);
				return () => {
					for (const id of timers) clearTimeout(id);
					clearTimeout(slowTimer);
				};
			}, [ready, settingsMirror]);

			useEffect(() => {
				let alive = true;
				Promise.all([fetchGroups(), fetchJson(pluginUrl(STATUS_URL))])
					.then(([data, status]) => { if (alive) setGroups(Array.isArray(status.body?.groups) ? status.body.groups : data.map((group) => ({ ...group, models: [], modelListAvailable: false }))); })
					.catch((error) => { if (alive) { setGroups([]); setGroupError(error.message); } });
				return () => { alive = false; };
			}, []);

			// 加载插件运行时鉴权状态
			useEffect(() => {
				let alive = true;
				fetchJson(pluginUrl(STATUS_URL))
					.then((res) => {
						if (!alive) return;
						if (res.ok && isPluginStatusPayload(res.body)) {
							setPluginStatus(res.body);
							if (res.body.authMode === 'none') setShowLogin(true);
						}
					})
					.catch(() => {});
				return () => { alive = false; };
			}, []);

			// 扫码/网页短码轮询（仅在 waiting/scanned 状态激活）
			const qrPollingId = qrSession && (qrSession.state === 'waiting' || qrSession.state === 'scanned')
				? qrSession.loginId
				: '';
			useEffect(() => {
				if (!qrPollingId) return undefined;
				let alive = true;
				let timer;
				const scheduleNext = () => {
					timer = setTimeout(async () => {
						if (!alive) return;
						try {
							const res = await fetchJson(pluginUrl(`${QR_URL}?action=poll`), {
								method: 'POST',
								body: { loginId: qrPollingId },
							});
							if (!alive) return;
							if (!res.ok || res.body?.ok !== true) {
								setQrSession((prev) => (prev && prev.loginId === qrPollingId
									? { ...prev, state: 'error', error: res.body?.error || `HTTP ${res.status}` }
									: prev));
								return;
							}
							const st = res.body.status;
							if (st === 'pending') {
								scheduleNext();
								return;
							}
							if (st === 'scanned') {
								setQrSession((prev) => (prev && prev.loginId === qrPollingId ? { ...prev, state: 'scanned' } : prev));
								scheduleNext();
								return;
							}
							if (st === 'approved') {
								if (isPluginStatusPayload(res.body)) setPluginStatus(res.body);
								setQrSession(null);
								setShowLogin(false);
								setAuthNote({ ok: true, text: `授权登录成功 · 已挂载 ${res.body.totalModels ?? 0} 个模型` });
								return;
							}
							setQrSession((prev) => (prev && prev.loginId === qrPollingId
								? { ...prev, state: st || 'expired' }
								: prev));
						} catch (err) {
							if (!alive) return;
							setQrSession((prev) => (prev && prev.loginId === qrPollingId
								? { ...prev, state: 'error', error: err?.message ?? String(err) }
								: prev));
						}
					}, 2000);
				};
				scheduleNext();
				return () => {
					alive = false;
					if (timer) clearTimeout(timer);
				};
			}, [qrPollingId]);

			const handleManualRefresh = useCallback(async () => {
				if (statusBusy) return;
				setStatusBusy(true);
				setAuthNote(null);
				try {
					const res = await fetchJson(pluginUrl(REFRESH_URL), { method: 'POST', body: {} });
					if (isPluginStatusPayload(res.body)) {
						setPluginStatus(res.body);
						setAuthNote({
							ok: true,
							text: `目录已刷新（${res.body.totalModels ?? 0} 个模型）`,
						});
					} else {
						setAuthNote({ ok: false, text: res.body?.error || `刷新失败（HTTP ${res.status}）` });
					}
				} catch (err) {
					setAuthNote({ ok: false, text: `刷新失败：${err?.message ?? err}` });
				} finally {
					setStatusBusy(false);
				}
			}, [statusBusy]);

			const handleStartQr = useCallback(async () => {
				if (qrBusy) return;
				setQrBusy(true);
				setLoginError('');
				setAuthNote(null);
				try {
					const res = await fetchJson(pluginUrl(`${QR_URL}?action=start`), { method: 'POST', body: {} });
					if (!res.ok || res.body?.ok !== true || !res.body?.loginId) {
						setQrSession({ state: 'error', error: res.body?.error || `生成失败（HTTP ${res.status}）` });
						return;
					}
					setQrSession({ ...res.body, state: 'waiting' });
				} catch (err) {
					setQrSession({ state: 'error', error: err?.message ?? String(err) });
				} finally {
					setQrBusy(false);
				}
			}, [qrBusy]);

			const handlePasswordLogin = useCallback(async (e) => {
				if (e && typeof e.preventDefault === 'function') e.preventDefault();
				if (loginBusy) return;
				if (!String(loginEmail).trim() || !loginPassword) {
					setLoginError('请输入邮箱与密码');
					return;
				}
				setLoginBusy(true);
				setLoginError('');
				setAuthNote(null);
				try {
					const res = await fetchJson(pluginUrl(LOGIN_URL), {
						method: 'POST',
						body: { email: String(loginEmail).trim(), password: loginPassword },
					});
					if (!res.ok || res.body?.ok !== true) {
						setLoginError(res.body?.error || `登录失败（HTTP ${res.status}）`);
						return;
					}
					if (isPluginStatusPayload(res.body)) setPluginStatus(res.body);
					setLoginPassword('');
					setQrSession(null);
					setShowLogin(false);
					setAuthNote({ ok: true, text: `登录成功 · 已挂载 ${res.body.totalModels ?? 0} 个模型` });
				} catch (err) {
					setLoginError(`登录失败：${err?.message ?? err}`);
				} finally {
					setLoginBusy(false);
				}
			}, [loginBusy, loginEmail, loginPassword]);

			const handleLogout = useCallback(async () => {
				if (statusBusy) return;
				setStatusBusy(true);
				setAuthNote(null);
				try {
					const res = await fetchJson(pluginUrl(LOGOUT_URL), { method: 'POST', body: {} });
					if (isPluginStatusPayload(res.body)) {
						setPluginStatus(res.body);
						if (res.body.authMode === 'none') setShowLogin(true);
					}
					setQrSession(null);
					setAuthNote({ ok: true, text: '已退出插件独立登录态' });
				} catch (err) {
					setAuthNote({ ok: false, text: `退出失败：${err?.message ?? err}` });
				} finally {
					setStatusBusy(false);
				}
			}, [statusBusy]);

			const value = useMemo(() => ({ ...server, ...(draft ?? {}) }), [server, draft]);
			const patch = useCallback((fields) => {
				setNote('');
				setDraft((prev) => ({ ...(prev ?? server), ...fields }));
			}, [server]);

			const enabledGroups = Array.isArray(value.enabledGroups) ? value.enabledGroups : [];
			// default 分组由独立开关 defaultGroup 决定（schema 默认 true）。
			// 注意：不能再用 enabledGroups 里是否含 'default' 来兜底——旧配置里常残留该值，
			// 会把用户刚取消勾选得到的 false 覆盖回 true，导致复选框怎么点都取消不了。
			const defaultGroupChecked = value.defaultGroup !== false;
			const modelIdsText = Array.isArray(value.enabledModelIds) ? value.enabledModelIds.join(', ')
				: typeof value.enabledModelIds === 'string' ? value.enabledModelIds : '';
			const modelsByGroup = value.enabledModelsByGroup && typeof value.enabledModelsByGroup === 'object'
				? value.enabledModelsByGroup : {};
			const patchGroupModels = useCallback((code, ids, reset = false) => {
				const next = { ...modelsByGroup };
				if (reset) delete next[code];
				else next[code] = ids;
				patch({ enabledModelsByGroup: next });
			}, [modelsByGroup, patch]);

			const save = useCallback(async () => {
				if (!settingsScope || busy) return;
				setBusy(true);
				setNote('');
				try {
					const next = { ...(draft ?? server) };
					const modelIds = modelIdsText.split(/[\s,，]+/).map((s) => s.trim()).filter(Boolean);
					const groups$1 = enabledGroups.filter((c) => c !== 'default');
					const fields = {
						enabled: value.enabled !== false,
						enabledGroups: groups$1,
						defaultGroup: defaultGroupChecked,
						enabledModelIds: modelIds,
						// 空数组表示“该分组不接入任何模型”，必须原样保存；丢弃它会让分组重新挂回全部模型。
						enabledModelsByGroup: Object.fromEntries(Object.entries(modelsByGroup)
							.map(([code, ids]) => [code, Array.isArray(ids) ? ids.filter(Boolean) : []])),
						refreshMinutes: Math.max(5, Math.round(Number(next.refreshMinutes) || 30)),
					};
					// apiKey 标了 role('secret')，describe 会脱敏省略；仅在用户实际编辑过时才写回，避免误清空已有 key
					if (draft && Object.prototype.hasOwnProperty.call(draft, 'apiKey')) {
						fields.apiKey = String(next.apiKey ?? '').trim();
					}
					let ok = true;
					if (typeof settingsScope.mutate === 'function') {
						const ops = Object.entries(fields).map(([field, v]) => ({ op: 'set', path: [field], value: v }));
						ok = Boolean(await settingsScope.mutate(ops));
					} else {
						for (const [field, v] of Object.entries(fields)) {
							if (!(await settingsScope.set(field, v))) ok = false;
						}
					}
					if (!ok) {
						setNote({ ok: false, text: '保存未生效：宿主拒绝了写入，请查看设置面板的错误说明' });
						return;
					}
					setDraft(undefined);
					setNote({ ok: true, text: groups$1.length === 0 && !defaultGroupChecked
						? '已保存 · 当前未启用任何分组，模型目录为空'
						: '已保存 · 模型目录正在按新配置重建' });
					// 保存后立即触发一次后端刷新，避免等 60s 配置巡检
					try {
						const refreshRes = await fetchJson(pluginUrl(REFRESH_URL), { method: 'POST', body: {} });
						if (refreshRes.ok && isPluginStatusPayload(refreshRes.body)) {
							setPluginStatus(refreshRes.body);
							const mounted = new Set((refreshRes.body.providers ?? []).filter((p) => p.modelCount > 0).map((p) => p.groupCode));
							const requested = fields.enabled ? [...(fields.defaultGroup ? ['default'] : []), ...fields.enabledGroups] : [];
							const missing = requested.filter((code) => !mounted.has(code));
							setNote(missing.length
								? { ok: false, text: `已保存 · 以下分组未挂载模型：${missing.join('、')}` }
								: { ok: true, text: `已保存 · 已挂载 ${refreshRes.body.totalModels ?? 0} 个模型` });
						} else {
							setNote({ ok: false, text: `已保存 · 刷新模型目录失败：${refreshRes.body?.error || `HTTP ${refreshRes.status}`}` });
						}
					} catch (error) {
						setNote({ ok: false, text: `已保存 · 刷新模型目录失败：${error?.message ?? error}` });
					}
				} catch (error) {
					setNote({ ok: false, text: `保存失败：${error?.message ?? error}` });
				} finally {
					setBusy(false);
				}
			}, [settingsScope, busy, draft, server, value, modelIdsText, enabledGroups, defaultGroupChecked]);

			const dirty = draft !== undefined;
			const authMode = pluginStatus?.authMode;
			const loginPanelOpen = showLogin || authMode === 'none';

			return react.createElement('div', { style: S.page },
				// 页头
				react.createElement('div', { style: S.head },
					react.createElement(NavIcon, { size: 28 }),
					react.createElement('div', { style: S.title }, 'God Agent (gptgod)'),
					react.createElement('div', { style: S.desc },
						'直连 gptgod.online 接入全部聊天模型（支持插件独立扫码/密码登录、纯 API Key，或未登录时自动复用本机 God Agent 凭据）。'),
				),
				// 账号与登录状态卡片
				react.createElement('div', { style: S.card },
					react.createElement('div', { style: { ...S.row, justifyContent: 'space-between' } },
						react.createElement('div', { style: S.row },
							react.createElement('span', { style: S.fieldTitle }, '账号与登录状态'),
							react.createElement('span', {
								style: authMode === 'none' ? S.badgeWarn : S.badgeBrand,
							}, AUTH_MODE_LABELS[authMode] ?? '正在检测状态…'),
							pluginStatus?.account?.email ? react.createElement('span', { style: S.status }, pluginStatus.account.email) : null,
							pluginStatus?.account?.credits != null ? react.createElement('span', { style: S.badge }, `积分 ${pluginStatus.account.credits}`) : null,
							typeof pluginStatus?.totalModels === 'number' ? react.createElement('span', { style: S.badge }, `${pluginStatus.totalModels} 模型`) : null,
						),
						react.createElement('div', { style: S.row },
							react.createElement('button', {
								type: 'button',
								style: { ...S.buttonSecondary, ...(statusBusy ? S.buttonDisabled : {}) },
								disabled: statusBusy,
								onClick: handleManualRefresh,
							}, statusBusy ? '刷新中…' : '刷新状态与目录'),
							authMode === 'standalone'
								? react.createElement('button', {
									type: 'button',
									style: { ...S.buttonSecondary, ...(statusBusy ? S.buttonDisabled : {}) },
									disabled: statusBusy,
									onClick: handleLogout,
								}, '退出登录')
								: react.createElement('button', {
									type: 'button',
									style: S.buttonSecondary,
									onClick: () => setShowLogin((prev) => !prev),
								}, loginPanelOpen ? '收起登录' : (authMode === 'none' ? '登录账号' : '切换独立登录')),
						),
					),
					pluginStatus?.lastError
						? react.createElement('p', { style: { ...S.status, ...S.statusError, margin: 0 } }, `最近同步提示：${pluginStatus.lastError}`)
						: null,
					authNote
						? react.createElement('p', { style: { ...S.status, ...(authNote.ok ? {} : S.statusError), margin: 0 } }, authNote.text)
						: null,
					loginPanelOpen ? react.createElement('div', { style: S.subPanel },
						react.createElement('div', { style: S.row },
							react.createElement('button', {
								type: 'button',
								style: loginTab === 'qr' ? S.tabActive : S.buttonSecondary,
								onClick: () => { setLoginTab('qr'); setLoginError(''); },
							}, '扫码 / 网页授权登录'),
							react.createElement('button', {
								type: 'button',
								style: loginTab === 'password' ? S.tabActive : S.buttonSecondary,
								onClick: () => { setLoginTab('password'); setLoginError(''); },
							}, '邮箱密码登录'),
						),
						loginTab === 'qr'
							? react.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
								react.createElement('p', { style: S.hint }, '无需输入密码：生成授权码后，可在已登录 gptgod 的浏览器中打开链接一键批准，或用手机扫码确认。'),
								react.createElement('div', { style: S.row },
									react.createElement('button', {
										type: 'button',
										style: { ...S.button, ...(qrBusy ? S.buttonDisabled : {}) },
										disabled: qrBusy,
										onClick: handleStartQr,
									}, qrBusy ? '生成中…' : (qrSession ? '重新生成授权码' : '生成授权二维码 / 短码')),
								),
								qrSession && qrSession.qr ? react.createElement('div', { style: S.qrWrap },
									react.createElement('div', { style: S.qrBox },
										react.createElement('svg', {
											width: 156,
											height: 156,
											viewBox: `0 0 ${qrSession.qr.size} ${qrSession.qr.size}`,
											shapeRendering: 'crispEdges',
											'aria-label': 'gptgod 授权二维码',
										},
											react.createElement('rect', { width: qrSession.qr.size, height: qrSession.qr.size, fill: '#ffffff' }),
											react.createElement('path', { d: qrSession.qr.path, fill: '#000000' }),
										),
									),
									react.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
										react.createElement('div', { style: S.row },
											react.createElement('span', { style: S.status }, '授权短码：'),
											react.createElement('span', { style: S.shortCode }, qrSession.displayCode || qrSession.code),
										),
										qrSession.url ? react.createElement('a', {
											href: qrSession.url,
											target: '_blank',
											rel: 'noopener noreferrer',
											style: S.buttonSecondary,
										}, '打开 gptgod 网页一键批准') : null,
										react.createElement('span', {
											style: {
												...S.status,
												...(qrSession.state === 'error' || qrSession.state === 'rejected' ? S.statusError : {}),
											},
										}, qrSession.state === 'scanned'
											? '已扫码，请在手机或网页点击批准…'
											: qrSession.state === 'expired'
												? '授权码已过期，请点击“重新生成授权码”'
												: qrSession.state === 'rejected'
													? '已拒绝本次授权'
													: qrSession.state === 'error'
														? `授权异常：${qrSession.error || '未知错误'}`
														: '等待扫码或网页确认…'),
									),
								) : (qrSession?.state === 'error'
									? react.createElement('p', { style: { ...S.status, ...S.statusError, margin: 0 } }, `生成授权码失败：${qrSession.error || '未知错误'}`)
									: null),
							)
							: react.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
								react.createElement('p', { style: S.hint }, '密码仅在插件本地做 MD5 摘要后直连 gptgod.online 验证，不会写入系统钥匙串，也可随时通过下方 API Key 免登录使用。'),
								react.createElement('input', {
									id: 'dsh-godagent-login-email',
									style: S.input,
									type: 'email',
									placeholder: 'gptgod 注册邮箱',
									value: loginEmail,
									onChange: (e) => { setLoginEmail(e.target.value); setLoginError(''); },
									spellCheck: false,
								}),
								react.createElement('input', {
									id: 'dsh-godagent-login-password',
									style: S.input,
									type: 'password',
									placeholder: '登录密码',
									value: loginPassword,
									onChange: (e) => { setLoginPassword(e.target.value); setLoginError(''); },
									onKeyDown: (e) => { if (e.key === 'Enter') handlePasswordLogin(e); },
								}),
								react.createElement('div', { style: S.row },
									react.createElement('button', {
										type: 'button',
										style: { ...S.button, ...(loginBusy ? S.buttonDisabled : {}) },
										disabled: loginBusy,
										onClick: handlePasswordLogin,
									}, loginBusy ? '登录中…' : '登录'),
									loginError ? react.createElement('span', { style: { ...S.status, ...S.statusError } }, loginError) : null,
								),
							),
					) : null,
				),
				// 表单
				react.createElement('div', { style: S.card },
					// 总开关
					react.createElement('label', { style: { ...S.row, cursor: 'pointer' } },
						react.createElement('input', {
							type: 'checkbox', style: S.check, checked: value.enabled !== false,
							onChange: (e) => patch({ enabled: e.target.checked }),
						}),
						'启用 God Agent (gptgod) 模型接入',
					),
					// API Key
					react.createElement('div', null,
						react.createElement('p', { style: S.fieldTitle }, 'API Key（可选，用于纯 API Key 免登录模式或覆盖 default 分组）'),
						react.createElement('input', {
							style: S.input, type: 'text', placeholder: 'sk-…（留空 = 由登录会话自动按分组签发临时令牌）',
							value: String(value.apiKey ?? ''), onChange: (e) => patch({ apiKey: e.target.value }),
							spellCheck: false,
						}),
						react.createElement('p', { style: S.hint },
							'已独立登录或复用本机 App 时无需填写（各分组自动签发 gat- 临时令牌）；若未登录账号，可直接在此填写 sk- Key 使用 default 分组。'),
					),
					// 分组
					react.createElement('div', null,
						react.createElement('p', { style: S.fieldTitle }, '启用分组'),
						react.createElement('p', { style: S.hint }, '每个分组一份独立模型清单与计费倍率；默认分组（1×）也可取消勾选。同名模型按倍率从低到高排序，模型选择器直接显示折算后的实际费率。'),
						groups === undefined
							? react.createElement('p', { style: S.status }, '正在读取分组目录…')
							: react.createElement('div', { style: S.groupList },
								groups.length === 0
									? react.createElement('p', { style: { ...S.status, ...(groupError ? S.statusError : {}) } },
										groupError ? `分组目录读取失败：${groupError}` : '分组目录为空')
									: groups.map((group) => {
										const code = group.code;
										const isDefault = code === 'default';
										const checked = isDefault ? defaultGroupChecked : enabledGroups.includes(code);
										const mult = Number(group.multiplier ?? 1);
										const modelIds = Array.isArray(group.models) ? group.models.filter((id) => id && id !== '*') : [];
										const selectedIds = Array.isArray(modelsByGroup[code]) ? modelsByGroup[code] : [];
										const isExpanded = expandedGroup === code;
										const filteredIds = modelIds.filter((id) => id.toLowerCase().includes(modelFilter.toLowerCase()));
										return react.createElement('div', { key: code },
											react.createElement('label', { key: code, style: { ...S.groupRow, ...(hoverRow === code ? S.groupRowHover : {}) }, onMouseEnter: () => setHoverRow(code), onMouseLeave: () => setHoverRow('') },
											react.createElement('input', { type: 'checkbox', style: S.check, checked, onChange: (e) => {
												if (isDefault) patch({ defaultGroup: e.target.checked });
												else { const next = new Set(enabledGroups); if (e.target.checked) next.add(code); else next.delete(code); patch({ enabledGroups: [...next] }); }
											} }),
											react.createElement('span', { style: { fontFamily: 'ui-monospace,SFMono-Regular,Menlo,Consolas,monospace' } }, code),
											react.createElement('span', { style: S.groupName }, group.name || ''),
											react.createElement('span', { style: S.badge }, `${mult}×`),
											react.createElement('span', { style: S.badge }, `${modelIds.length || group.model_count || 0} 模型`),
											react.createElement('button', { type: 'button', style: S.buttonSecondary, onClick: () => { setExpandedGroup(isExpanded ? '' : code); setModelFilter(''); } }, isExpanded ? '收起模型' : '选择模型'),
										),
										isExpanded ? (modelIds.length
											? react.createElement('div', { style: { ...S.subPanel, margin: '0 6px 6px 28px' } },
												react.createElement('div', { style: S.row },
												react.createElement('span', { style: S.hint }, `${Object.prototype.hasOwnProperty.call(modelsByGroup, code) ? selectedIds.length : modelIds.length} / ${modelIds.length} 已选`),
													react.createElement('button', { type: 'button', style: S.buttonSecondary, onClick: () => patchGroupModels(code, [], true) }, '全选'),
													react.createElement('button', { type: 'button', style: S.buttonSecondary, onClick: () => patchGroupModels(code, []) }, '清空'),
												),
												modelIds.length > 20 ? react.createElement('input', { style: S.input, placeholder: '筛选模型 ID', value: modelFilter, onChange: (e) => setModelFilter(e.target.value) }) : null,
												react.createElement('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(220px,1fr))', gap: 2, maxHeight: 220, overflowY: 'auto' } },
													...filteredIds.map((id) => {
													// 未配置时视为全选：勾选与取消都基于“此刻已选中的模型”（currentIds）增删。
													// 不能基于整份模型清单，否则取消第二个模型时会把之前取消的重新选中。
													const hasSelection = Object.prototype.hasOwnProperty.call(modelsByGroup, code);
													const currentIds = hasSelection ? selectedIds : modelIds;
													const chosen = !hasSelection || selectedIds.includes(id);
													return react.createElement('label', { key: id, style: S.row }, react.createElement('input', { type: 'checkbox', style: S.check, checked: chosen, onChange: () => patchGroupModels(code, chosen ? currentIds.filter((item) => item !== id) : (currentIds.includes(id) ? currentIds : [...currentIds, id])) }), react.createElement('span', { style: S.groupName, title: id }, id));
													}),
												),
											)
											: react.createElement('p', { style: S.hint }, group.modelListAvailable === false ? '模型清单暂不可用；刷新页面后重试。' : '该分组未提供可枚举模型清单；请使用下方全局模型白名单。')) : null,
										);
									}),
							),
					),
					// 模型白名单
					react.createElement('div', null,
						react.createElement('p', { style: S.fieldTitle }, '模型白名单（可选）'),
						react.createElement('textarea', {
							style: S.textarea, placeholder: '留空 = 接入全部聊天模型；填写模型 id（逗号或换行分隔）只接入这些模型，跨所有启用分组生效',
							value: modelIdsText, onChange: (e) => patch({ enabledModelIds: e.target.value }), spellCheck: false,
						}),
					),
					// 刷新周期
					react.createElement('div', { style: S.row },
						react.createElement('label', { style: S.row, htmlFor: 'dsh-godagent-refresh' }, '目录刷新周期'),
						react.createElement('input', {
							id: 'dsh-godagent-refresh', style: { ...S.input, width: 72 }, type: 'number', min: 5,
							value: String(value.refreshMinutes ?? 30), onChange: (e) => patch({ refreshMinutes: e.target.value }),
						}),
						react.createElement('span', { style: S.hint }, '分钟'),
					),
					// 保存
					react.createElement('div', { style: { ...S.row, gap: 10 } },
						react.createElement('button', {
							style: { ...S.button, ...(busy || !ready || !dirty ? S.buttonDisabled : {}) },
							disabled: busy || !ready || !dirty, onClick: save,
						}, busy ? '保存中…' : '保存'),
						!ready ? react.createElement('span', { style: S.status },
						snapshot?.status === 'unavailable'
							? '宿主未提供 God Agent 配置表单（硬刷新页面 / 重启 DSH 后重试）'
							: (retrying
								? '正在重新读取 God Agent 主配置...'
								: (slow
									? `等待God Agent主配置就绪...${mirrorSnap?.error ? `（${mirrorSnap.error}）` : '（可点"重试"，或硬刷新 Cmd+Shift+R）'}`
									: '等待God Agent主配置就绪...'))) : null,
						!ready && (slow || mirrorSnap?.error) && !retrying ? react.createElement('button', {
							style: S.button,
							onClick: retryDescribe,
						}, '重试') : null,
						dirty && ready && !busy ? react.createElement('span', { style: S.status }, '有未保存的修改') : null,
						note ? react.createElement('span', { style: { ...S.status, ...(note.ok ? {} : S.statusError) } }, note.text) : null,
					),
				),
			);
		}
		//#endregion

		//#region 导航图标（内联 SVG，无需静态资源路由）
		function NavIcon({ size = 16, active = true }) {
			return react.createElement('svg', {
				width: size, height: size, viewBox: '0 0 32 32', style: S.navIcon,
				opacity: active === false ? 0.75 : 1, 'aria-hidden': true,
			},
				react.createElement('rect', { x: 1, y: 1, width: 30, height: 30, rx: 8, fill: '#5686fe' }),
				react.createElement('path', {
					d: 'M22.5 12.2a7.4 7.4 0 1 0 .5 3.4h-6.6v2.9h3.5a4.6 4.6 0 1 1-1.2-4.6l2.1-2.1a7.4 7.4 0 0 0-12.3 5.4 7.4 7.4 0 0 0 13.9 3.5z',
					fill: '#fff',
				}),
				react.createElement('circle', { cx: 23.5, cy: 23.5, r: 3.2, fill: '#ffd257' }),
			);
		}
		//#endregion

		//#region 入口
		const inject = ['slots', 'configForms'];

		function apply(ctx) {
			try {
				const forms = ctx.configForms ?? ctx.get('configForms');
				const settingsMirror = typeof forms?.describe === 'function' ? forms.describe() : undefined;

				let boundNs = PLUGIN_ID;
				let settingsScope = typeof forms?.get === 'function' ? forms.get(PLUGIN_ID) : undefined;
				let liveDisposers = [];

				const disposeSlots = () => {
					for (const dispose of liveDisposers) try { dispose(); } catch {}
					liveDisposers = [];
				};

				const registerAllSlots = () => {
					const disposers = [];
					try {
						const sectionInject = ctx.slots.inject('settings.section', () => ctx.slots.register({
							name: 'settings.section',
							id: PLUGIN_ID,
							order: 36,
							label: () => 'God Agent',
							inject: () => ({ settingsScope, settingsMirror, surface: 'settings' }),
						}, GodAgentSettingsCard));
						disposers.push(sectionInject);
					} catch (error) {
						console.error('[dsh-connect-godagent] settings section failed to register:', error);
					}
					try {
						const iconInject = ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
							name: 'settings.section.icon',
							id: PLUGIN_ID,
						}, NavIcon));
						disposers.push(iconInject);
					} catch (error) {
						console.error('[dsh-connect-godagent] settings nav icon failed to register:', error);
					}
					return disposers;
				};

				const rebindSlots = () => {
					disposeSlots();
					liveDisposers = registerAllSlots();
				};

				ctx.effect(() => disposeSlots, 'dsh-connect-godagent: settings slots');

				const candidates = [PLUGIN_ID, `include:${PLUGIN_ID}`];
				if (forms && typeof forms.whileServed === 'function') {
					ctx.effect(() => forms.whileServed(candidates, (served) => {
						const ns = candidates.find((candidate) => served.has(candidate))
							?? [...served].find((entry) => /godagent/i.test(entry));
						if (ns !== undefined) {
							const nextScope = forms.get(ns);
							if (nextScope !== settingsScope || ns !== boundNs) {
								boundNs = ns;
								settingsScope = nextScope;
								rebindSlots();
							}
						}
						return () => {};
					}), 'dsh-connect-godagent: settings namespace binding');
				}
				rebindSlots();
			} catch (error) {
				console.error('[dsh-connect-godagent] client card failed to load (host provider unaffected):', error);
			}
		}
		//#endregion

		exports.apply = apply;
		exports.inject = inject;
		exports.name = PLUGIN_ID;
		return module.exports;
	},
});

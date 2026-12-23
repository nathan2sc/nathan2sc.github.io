/* 스테이블코인 모니터링 — 정적 JSON을 읽어 화면을 그린다. 의존성 없음. */
(() => {
  "use strict";

  const $ = (s) => document.querySelector(s);
  const GRADE_KO = { sound: "정상", watch: "주의", breach: "경보", unknown: "미측정" };
  const SCALE_BP = 150; // 계기판 눈금 한계
  let PAST_SHA = null;   // 과거 시점 보기 중이면 그 커밋(실시간 갱신 끔)

  // ── 포맷 ────────────────────────────────────────────────
  // 백만 단위는 1억 미만이면 소수 한 자리까지 둔다("$55M" → "$55.4M").
  // 백만 미만은 천 단위 쉼표를 찍는다("153281" → "153,281").
  const usd = (n) => {
    if (n == null || !isFinite(n)) return "—";
    const a = Math.abs(n);
    if (a >= 1e12) return (n / 1e12).toFixed(2) + "T";
    if (a >= 1e9) return (n / 1e9).toFixed(1) + "B";
    if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e8 ? 0 : 1) + "M";
    return Math.round(n).toLocaleString("en-US");
  };
  // 원화 환산 — 스냅숏의 USD/KRW 기준환율(Frankfurter)로. "246.7조원", "5,620억원".
  let FX_KRW = null, FX_DATE = "", FX_EUR = null; // FX_EUR: 1달러당 유로
  const krwWon = (w) => {
    if (w == null || !isFinite(w)) return "";
    const a = Math.abs(w);
    if (a >= 1e12) return (w / 1e12).toFixed(a >= 1e14 ? 0 : 1) + "조원";
    if (a >= 1e8) return Math.round(w / 1e8).toLocaleString("ko-KR") + "억원";
    if (a >= 1e4) return Math.round(w / 1e4).toLocaleString("ko-KR") + "만원";
    return a > 0 ? "1만원 미만" : "0원";
  };
  const wonOf = (usdV) => (FX_KRW && usdV != null ? krwWon(usdV * FX_KRW) : "");
  const wonSub = (usdV) => {
    const t = wonOf(usdV);
    return t ? `<span class="krw-sub">${t}</span>` : "";
  };

  // 기준선처럼 딱 떨어지는 값은 ".0" 을 떼어 읽는다("$50.0M" → "$50M").
  const usdR = (n) => usd(n).replace(/\.0(?=[MBT]$)/, "");
  // 감시목록·소형 통화용. 백만 달러 아래도 읽히게 K 단위를 쓴다.
  const usdC = (n) => {
    if (n == null || !isFinite(n)) return "—";
    if (Math.abs(n) >= 1e6) return usd(n);
    if (Math.abs(n) >= 1e3) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + "K";
    return n.toFixed(0);
  };
  // 점유율. 0.1% 미만은 유효숫자 두 자리로, 0.001% 미만은 부등호로.
  const shareTxt = (v, amount) => {
    if (v == null || !isFinite(v)) return "—";
    if (v === 0) return amount > 0 ? "<0.001%" : "0%";
    if (v < 0.001) return "<0.001%";
    if (v < 0.1) return Number(v.toPrecision(2)) + "%";
    return v.toFixed(1) + "%";
  };
  // 자기 통화 금액. 원·엔은 만·억 단위로 읽는 편이 직관적이다.
  const CUR_SIGN = { KRW: "₩", JPY: "¥" };
  const localAmt = (n, cur) => {
    if (n == null || !isFinite(n)) return "—";
    const sign = CUR_SIGN[cur] || "";
    const tail = sign ? "" : " " + cur;
    const a = Math.abs(n);
    let body;
    if (a >= 1e8) body = (n / 1e8).toFixed(a >= 1e10 ? 0 : 1) + "억";
    else if (a >= 1e4) body = Math.round(n / 1e4).toLocaleString("ko-KR") + "만";
    else body = Math.round(n).toLocaleString("ko-KR");
    return sign + body + tail;
  };
  const signed = (n, d = 2, suf = "") =>
    n == null || !isFinite(n) ? "—" : (n > 0 ? "+" : n < 0 ? "−" : "") + Math.abs(n).toFixed(d) + suf;
  // 표의 증감률: 1,000% 넘는 값(신규 발행 직후 등)은 소수점을 떼어 칸이 넓어지지 않게 한다.
  const chgTxt = (n) => n != null && Math.abs(n) >= 1000
    ? `<span title="${signed(n, 1, "%")}">${signed(n, 0, "%")}</span>` : signed(n, 1, "%");
  const pct = (n, d = 2) => (n == null ? "—" : n.toFixed(d) + "%");
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const esc = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  const fmtTime = (iso) => {
    const dt = new Date(iso);
    if (isNaN(dt)) return iso || "—";
    return dt.toLocaleString("ko-KR", {
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Seoul",
    }).replace(/\.\s?/g, ".").replace(/\.$/, "") + " KST";
  };

  // ── 핵심 문장 ───────────────────────────────────────────
  // 각 절 제목 바로 아래에 "그래서 지금 어떤가"를 한 문장으로 적는다
  // (영란은행 금융안정보고서·영국 정부 통계 차트 지침의 '서술형 제목' 방식).
  // 숫자는 전부 같은 화면에 그려지는 데이터에서 계산한다.
  function setLead(id, html) {
    const el = document.getElementById("lead-" + id);
    if (!el) return;
    el.innerHTML = html || "";
    el.hidden = !html;
  }
  const bold = (s) => `<b>${esc(s)}</b>`;
  const pctTxt = (v, d = 1) => (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(d) + "%";

  // ── 오늘의 주요 신호 ─────────────────────────────────────
  // 상단 상태 카드 아래 한 줄 목록. 데이터 파일마다 따로 도착하므로 출처별로
  // 모아 두었다가 도착할 때마다 다시 그린다. 심각도 순, 최대 5개.
  const SIGNALS = {};
  const SEV_RANK = { breach: 3, watch: 2, info: 1 };
  const SEV_KO = { breach: "경보", watch: "주의", info: "참고" };

  function putSignals(source, items) {
    SIGNALS[source] = items || [];
    const all = Object.values(SIGNALS).flat()
      .sort((x, y) => (SEV_RANK[y.sev] || 0) - (SEV_RANK[x.sev] || 0));
    const row = $("#signals-row"), ul = $("#signals");
    if (!row || !ul) return;
    if (!all.length) { row.hidden = true; return; }
    ul.innerHTML = all.slice(0, 5).map((g) => `<li class="sig sig--${g.sev}">
      <span class="sig-sev"><i aria-hidden="true"></i>${SEV_KO[g.sev]}</span>
      <span class="sig-txt">${g.html}</span>
      ${g.tab ? `<a class="sig-go" href="#${g.tab}" data-tab="${g.tab}"${g.target ? ` data-target="${g.target}"` : ""}${g.filter ? ` data-filter="${g.filter}"` : ""}${g.row ? ` data-row="${esc(g.row)}"` : ""}>보기<span class="sr"> — ${esc(g.label || "")}</span></a>` : ""}
    </li>`).join("");
    row.hidden = false;
  }

  // "n분 전" — 데이터가 얼마나 신선한지 기준시각 옆에 붙인다.
  function ageTxt(iso) {
    const t = new Date(iso).getTime();
    if (!isFinite(t)) return "";
    const m = Math.max(0, Math.round((Date.now() - t) / 60000));
    if (m < 1) return "방금";
    if (m < 60) return `${m}분 전`;
    const h = Math.floor(m / 60);
    if (h < 48) return `${h}시간 전`;
    return `${Math.floor(h / 24)}일 전`;
  }

  // ── 상단 상태 ───────────────────────────────────────────
  function renderStatus(d) {
    const t = d.totals, c = d.concentration, m = d.meta;

    $("#stamp-time").textContent = fmtTime(m.generated_at);
    const ageH = (Date.now() - new Date(m.generated_at).getTime()) / 3.6e6;
    const stamp = $("#stamp-time");
    stamp.insertAdjacentHTML("beforeend",
      ` <span class="stamp-age${ageH > 6 ? " is-stale" : ""}">${esc(ageTxt(m.generated_at))}</span>`);
    if (ageH > 6) stamp.title = "마지막 수집 후 6시간이 넘었습니다. 수집 작업이 지연·실패했을 수 있습니다.";
    // 원천(DefiLlama) 이상으로 직전 값을 유지했거나, 이상이 이어진 채 새 값을 게시한 경우.
    const sa = m.source_anomaly;
    if (sa) {
      const tip = `${sa.note || ""}\n감지 ${fmtTime(sa.detected_at)} · ${sa.count || (sa.reasons || []).length}건`
        + (sa.reasons || []).slice(0, 5).map((r) => "\n· " + r).join("");
      stamp.insertAdjacentHTML("beforeend",
        ` <span class="stamp-age is-stale" tabindex="0" data-tip="${esc(tip)}">`
        + `${sa.held ? "원천 이상 — 직전 값 유지" : "원천 이상 — 값 확인 필요"}</span>`);
    }
    $("#stamp-src").textContent = m.source || "—";
    $("#stamp-count").textContent = `${m.asset_count}종목`;
    $("#foot-time").textContent = fmtTime(m.generated_at);
    if (m.is_sample) $("#sample-band").hidden = false;

    const g = t.system_grade;
    const verdict = $("#verdict");
    if (verdict) verdict.setAttribute("data-grade", g || "unknown");
    $("#verdict-dot").className = "dot is-" + g;
    $("#verdict-label").textContent = "시스템 " + (GRADE_KO[g] || g);
    $("#verdict-label").className = "verdict-label t-" + g;

    // 시스템 등급은 시장 비중 기준 이상 종목(시장 영향 종목)의 경보로만 '경보'가 된다.
    // 구버전 snapshot 에는 systemic_breach_count 가 없으므로 그때는 예전 문구를 쓴다.
    const sysShare = (m.thresholds || {}).systemic_share_pct;
    const sysBreach = t.systemic_breach_count;
    const smallBreach = sysBreach != null ? t.breach_count - sysBreach : 0;
    // 시장 영향 종목은 '액면 × max(현재, 30일 전 수량)'으로 정한다. 대량 상환 중인 종목은 지금 비중이
    // 기준 아래여도 포함되므로, 그런 종목은 지금 비중과 판정 기준 비중을 함께 밝힌다.
    const sysAlerts = (d.alerts || []).filter((a) => a.grade === "breach" && a.systemic);
    const shareNow = (a) => (t.circulating_usd ? a.mcap_usd / t.circulating_usd * 100 : null);
    const sysNames = sysAlerts.map((a) => a.label || a.symbol);
    const sysBelow = sysAlerts.filter((a) => sysShare != null && shareNow(a) != null && shareNow(a) < sysShare
      && a.systemic_basis_share != null);
    const notes = {
      breach: sysBreach == null
        ? `${t.breach_count}개 종목이 경보 구간에 있습니다.`
        : sysBreach
          ? (sysNames.length === sysBreach
            ? `시장 영향 종목 ${sysBreach}개(${sysNames.join(", ")})가 경보 구간에 있습니다.`
              + sysBelow.map((a) => ` ${a.label || a.symbol}의 지금 비중은 ${shareNow(a).toFixed(2)}%지만 30일 전 규모 기준 ${a.systemic_basis_share.toFixed(2)}%라 포함합니다.`).join("")
            : `시장 비중 ${sysShare}% 이상 종목 ${sysBreach}개가 경보 구간에 있습니다.`)
          : "합성 위험점수가 경보선을 넘었습니다.",
      watch: smallBreach > 0
        ? `경보 ${smallBreach}종은 시장 비중 ${sysShare}% 미만이라 개별 종목 문제로 보고, 시스템은 주의로 둡니다.`
        : t.watch_count
          ? `${t.watch_count}개 종목이 주의 구간이거나 구조 지표가 관측선을 넘었습니다.`
          : "구조 지표가 관측선을 넘었습니다.",
      sound: "관측 대상 전 종목이 허용 구간 안에 있습니다.",
    };
    $("#verdict-note").textContent = notes[g] || "";

    $("#f-total").textContent = "$" + usd(t.circulating_usd);
    $("#f-total-s").textContent = "1일 순증감 " + (t.net_1d_usd >= 0 ? "+$" : "−$") + usd(Math.abs(t.net_1d_usd));
    $("#f-peg").textContent = `${t.breach_count} / ${t.watch_count}`;
    $("#f-peg").className = "fig-v t-" + (t.breach_count ? "breach" : t.watch_count ? "watch" : "sound");

    // 합성 위험점수 (구버전 snapshot 에는 없을 수 있음)
    const riskEl = $("#f-risk");
    if (riskEl) {
      const rs = t.risk_score != null ? t.risk_score : (d.risk && d.risk.score);
      const rg = t.risk_grade || (d.risk && d.risk.grade) || "unknown";
      const rgCls = rg === "breach" ? "breach" : rg === "watch" ? "watch" : "sound";
      riskEl.textContent = rs != null ? Number(rs).toFixed(1) : "—";
      riskEl.className = "fig-v t-" + rgCls;
      const thrR = m.thresholds || {};
      const rsNote = $("#f-risk-s");
      if (rsNote) {
        const rk = d.risk || {};
        rsNote.textContent = rs != null
          ? `주의 ${thrR.risk_watch ?? 35} · 경보 ${thrR.risk_breach ?? 60}` +
            (rk.systemic_count ? ` · 비중 ${rk.systemic_share_pct}%↑ ${rk.systemic_count}종 기준` : "") +
            (t.price_degraded_count ? ` · 가격품질 저하 ${t.price_degraded_count}종` : "")
          : "0–100 · 페그·상환·집중·알고·가격품질";
      }
      // 미니 바: 숫자 아래에 위험 정도를 한눈에
      let meter = riskEl.parentElement && riskEl.parentElement.querySelector(".risk-meter");
      if (!meter && riskEl.parentElement && rs != null) {
        meter = document.createElement("span");
        meter.className = "risk-meter";
        meter.setAttribute("aria-hidden", "true");
        meter.innerHTML = "<i></i>";
        riskEl.parentElement.appendChild(meter);
      }
      if (meter) {
        meter.className = "risk-meter is-" + rgCls;
        const fill = meter.querySelector("i");
        if (fill) {
          const w = Math.max(0, Math.min(100, Number(rs) || 0));
          requestAnimationFrame(() => { fill.style.width = w + "%"; });
        }
      }
    }

    const hhiV = c.hhi_issuer, thr = m.thresholds.hhi_concentrated;
    $("#f-hhi").textContent = hhiV.toLocaleString("en-US", { maximumFractionDigits: 0 });
    $("#f-hhi").className = "fig-v t-" + (hhiV >= thr ? "watch" : "sound");
    $("#f-hhi-s").textContent = `상위 3종목 ${c.top3_share.toFixed(1)}% · ${thr.toLocaleString()} 초과 시 고집중`;

    // 주요 신호 — 종목 경보·주의와 구조 지표
    const sig = [];
    const sysThr = (m.thresholds || {}).systemic_share_pct;
    (d.alerts || []).filter((a) => a.grade === "breach").slice(0, 3).forEach((a) => {
      const why = a.grade_peg === "breach"
        ? `페그 ${signed(a.dev_bp, 1)}bp 이탈`
        : a.grade_redemption === "breach" ? `30일 발행잔액 ${signed(a.chg_30d, 1, "%")}` : "경보 구간";
      // 시장 영향 종목이 아니면 '개별 종목'으로 밝힌다(시스템 등급에는 주의로만 반영).
      // 판정은 ETL 이 남긴 systemic(액면 × max(현재, 30일 전 수량))을 따른다. 옛 스냅숏만 지금 비중으로 대신한다.
      const sh = t.circulating_usd ? a.mcap_usd / t.circulating_usd * 100 : null;
      const shTxt = sh == null ? "" : sh < 0.01 ? "0.01% 미만" : sh.toFixed(2) + "%";
      const sysA = a.systemic != null ? a.systemic : !(sysThr != null && sh != null && sh < sysThr);
      let tag = "";
      if (!sysA) tag = ` · 비중 ${shTxt}, 개별 종목`;
      else if (a.systemic != null) {
        const below = sysThr != null && sh != null && sh < sysThr && a.systemic_basis_share != null;
        tag = below ? ` · 비중 ${shTxt}(30일 전 규모 ${a.systemic_basis_share.toFixed(2)}%), 시장 영향 종목` : " · 시장 영향 종목";
      }
      // "보기"는 그 종목의 표 행으로 보낸다. 상환 경보 종목이나 계기판(상위 16종·국내 상장)에
      // 없는 종목도 표에는 모두 있다. id 가 없는 옛 스냅숏만 계기판으로 보낸다.
      const go = a.id != null ? { tab: "issuance", target: "h-table", row: String(a.id) } : { tab: "peg", target: "gauge" };
      sig.push({ sev: "breach", ...go, label: a.label || a.symbol,
        html: `${bold(a.label || a.symbol)} ${esc(why)} <span class="sig-dim">· 발행잔액 $${esc(usd(a.mcap_usd))}`
          + tag + "</span>" });
    });
    // 원천 값이 멈춘 종목 — 등급에서 무엇을 뺐는지 밝힌다.
    const stl = d.source_staleness || {};
    const stN = (stl.supply || []).length + (stl.price || []).length;
    if (stN) {
      // 같은 종목이 발행량·가격 양쪽에 걸리면 한 번만 센다. 기호가 겹치는 다른 종목(예: AP USDA·Avalon USDa)은
      // ETL 이 붙인 label(이름)로 구분한다 — 경보 종목과 멈춘 종목을 같은 것으로 읽지 않도록.
      const uniq = [...(stl.supply || []), ...(stl.price || [])].map((x) => x.label || x.symbol)
        .filter((v, i, arr) => arr.indexOf(v) === i);
      const names = uniq.slice(0, 3).join(", ");
      sig.push({ sev: "info", tab: "issuance", target: "h-table", label: "원천 갱신 정지",
        html: `원천 값이 멈춘 종목 ${bold(names)}${uniq.length > 3 ? ` 등 ${uniq.length}종` : ""} <span class="sig-dim">— 멈춘 발행량·48시간 넘은 가격은 증감률·등급에서 뺌</span>` });
    }
    // 종목 하나의 원천 단절(집계 방식 변경 등) — 그 종목만 증감률·상환 등급에서 뺐다.
    const sbs = (d.source_breaks && d.source_breaks.items) || [];
    if (sbs.length) {
      const sus = sbs.filter((x) => x.kind === "suspected");
      sig.push({ sev: sus.length ? "watch" : "info", tab: "issuance", target: "h-struct", label: "원천 집계 단절",
        html: `원천 집계가 끊긴 종목 ${bold(sbs.slice(0, 3).map((x) => x.symbol).join(", "))}${sbs.length > 3 ? " 등" : ""} <span class="sig-dim">— ${sus.length ? "집계 변경인지 확인 필요, " : "집계 방식 변경(출처 확인), "}끊긴 구간의 증감률·상환 등급은 뺌</span>` });
    }
    // 원천 목록에서 통째로 사라진 대형 종목 — 총 발행잔액이 줄어 보이는 이유를 밝힌다.
    const dr = d.source_dropped || {};
    if ((dr.items || []).length) {
      const names = dr.items.slice(0, 3).map((x) => x.symbol).join(", ");
      sig.push({ sev: "info", tab: "issuance", target: "h-struct", label: "원천 목록 변동",
        html: `원천 목록에서 빠진 종목 ${bold(names)}${dr.items.length > 3 ? " 등" : ""} <span class="sig-dim">— 직전 합계 $${esc(usd(dr.usd))}만큼 총 발행잔액에서 빠짐(값은 채우지 않음)</span>` });
    }
    const pcN = ((d.peg_candidates && d.peg_candidates.items) || []).filter((x) => x.new);
    if (pcN.length) {
      sig.push({ sev: "watch", tab: "issuance", target: "h-struct", label: "새 원화·엔화 페그",
        html: `감시목록 밖 새 ${esc(pcN[0].peg_currency)} 페그 종목 ${bold(pcN.map((x) => x.symbol).join(", "))} <span class="sig-dim">— 발행사·관할 확인 후 감시목록 편입 판단</span>` });
    }
    // 원천 수량을 공식 컨트랙트로 보정했거나 총액이 다른 집계와 크게 벌어진 경우
    const xcA = (d.supply_crosscheck && d.supply_crosscheck.applied) || [];
    if (xcA.length) {
      sig.push({ sev: "info", tab: "issuance", target: "h-xc", label: "원천 단위 보정",
        html: `원천 수량을 공식 컨트랙트 기준으로 보정 ${bold(xcA.map((a) => a.symbol).join(", "))} <span class="sig-dim">— 원천이 개수 칸에 달러 금액을 넣은 것으로 의심</span>` });
    }
    const tcx = d.total_crosscheck;
    if (tcx && tcx.flag) {
      sig.push({ sev: "watch", tab: "issuance", target: "h-xc", label: "총액 대조",
        html: `총 발행잔액이 CoinGecko 집계와 ${bold(signed(tcx.gap_pct, 1, "%"))} 차이 <span class="sig-dim">— 어느 한쪽 집계 범위가 바뀌었을 수 있음</span>` });
    }
    // alerts 는 상위 12건만 실려 오므로 건수는 totals 에서 읽는다.
    const watchN = d.totals.watch_count || 0;
    if (watchN) {
      sig.push({ sev: "watch", tab: "issuance", target: "h-table", filter: "alert", label: "주의 종목",
        // 앞의 심각도 표지가 이미 '주의'라서 본문에는 '주의'를 되풀이하지 않는다(2026-11-11, '주의 주의 18종' 표기).
        html: `관측선을 넘은 종목 ${bold(watchN + "종")} <span class="sig-dim">— 페그 편차 또는 30일 상환·가격 품질</span>` });
    }
    if (c.hhi_issuer >= m.thresholds.hhi_concentrated) {
      const top = (d.assets || [])[0];
      sig.push({ sev: "info", tab: "issuance", target: "h-struct", label: "발행 집중도",
        html: `발행 집중도 ${bold("HHI " + c.hhi_issuer.toLocaleString("en-US", { maximumFractionDigits: 0 }))} 고집중`
          + (top ? ` <span class="sig-dim">· ${esc(top.symbol)} 한 종목이 ${top.share.toFixed(1)}%</span>` : "") });
    }
    putSignals("snapshot", sig);

    // 발행 구조 핵심 문장
    const top1 = (d.assets || [])[0];
    if (top1) {
      setLead("struct",
        `${bold(top1.symbol)} 한 종목이 ${bold(top1.share.toFixed(1) + "%")}, 상위 3종목이 ${bold(c.top3_share.toFixed(1) + "%")}를 차지합니다`
        + ` (HHI ${c.hhi_issuer.toLocaleString("en-US", { maximumFractionDigits: 0 })}`
        + (c.hhi_issuer >= m.thresholds.hhi_concentrated ? ", 고집중)." : ")."));
    }

    $("#f-algo").textContent = pct(c.algo_share);
    $("#f-algo").className = "fig-v t-" + (c.algo_share >= m.thresholds.algo_share_watch ? "watch" : "sound");
  }

  // ── 시그니처: 페그 편차 계기판 ──────────────────────────
  // 계기판 행에서만 쓰는 클래스는 .grow-asset 로 따로 둔다. .grow 는 동결 조치
  // 탭의 지갑 레인과 공유하므로 여기서 스타일을 얹으면 그쪽까지 번진다.
  let GAUGE_ROWS = []; // 개요 패널이 참조할 행 데이터

  // 이자부(가격 누적형) 상품인지. 판정은 ETL(etl/yield_bearing.json)이 하고
  // 화면은 행에 붙어 온 yield_bearing 플래그만 읽는다. 다만 이 커밋 이전에
  // 만들어진 snapshot.json 에는 그 필드가 없어서, 그런 파일을 열었을 때 USYC 가
  // 다시 +1300bp 로 튀지 않도록 심볼 몇 개만 최소한의 대비책으로 들고 있는다.
  // 목록 관리의 정본은 어디까지나 etl/yield_bearing.json 쪽이다.
  const YB_FALLBACK = new Set(["USYC", "USDY", "OUSG", "USTB", "TBILL"]);
  const isYieldBearing = (a) =>
    a.yield_bearing === true || (a.yield_bearing == null && YB_FALLBACK.has(String(a.symbol || "").toUpperCase()));

  // ── 종목 로고 ───────────────────────────────────────────
  // icon_url 은 ETL 이 응답 필드로 슬러그를 만들 수 있었을 때만 채워진다.
  // 비어 있으면(예전 수집분이거나 필드가 없는 경우) 아이콘 자리를 아예 만들지
  // 않고 심볼 텍스트만 남긴다.
  //
  // 외부 CDN 은 언제든 죽을 수 있다. onerror 로 img 만 감추면 감싼 원이 자리를
  // 지키고 있어서 행 높이도 열 정렬도 흔들리지 않는다. 깨진 이미지 아이콘이
  // 보이는 일은 없다.
  const hasIcons = (rows) => rows.some((a) => a && a.icon_url);
  const iconCell = (a) => `<span class="cicon">${a.icon_url
    ? `<img src="${esc(a.icon_url)}" alt="" width="24" height="24" loading="lazy"
        decoding="async" referrerpolicy="no-referrer" onerror="this.hidden=true">`
    : ""}</span>`;

  function renderGauge(d) {
    const list = $("#gauge-list");
    // 발행잔액 상위 16종 + 그 밖의 국내 원화마켓 상장 종목(달러 페그). 국내 상장 여부는 매시 갱신되는
    // listings.json 을 그대로 읽으므로 상장·폐지가 바로 반영된다(거래지원 목록을 읽은 뒤 다시 그린다).
    const usd = d.assets.filter((a) => a.peg_currency === "USD" && !isYieldBearing(a));
    const top = usd.slice(0, 16);
    const krExtra = usd.slice(16).filter((a) => { const k = krOf(krKey(a)); return !!(k && k.krw_count > 0); });
    const rows = top.concat(krExtra);
    const krSet = new Set(krExtra.map((a) => a.id));
    GAUGE_ROWS = rows;
    const pos = (bp) => 50 + (clamp(bp, -SCALE_BP, SCALE_BP) / SCALE_BP) * 50;

    // 아이콘이 하나라도 있으면 모든 행에 자리를 만들어 종목 칸을 넓힌다.
    // 하나도 없으면 예전 폭 그대로 간다.
    const icons = hasIcons(rows);
    list.classList.toggle("has-icons", icons);
    const ghead = document.querySelector("#gauge .ghead");
    if (ghead) ghead.classList.toggle("has-icons", icons);

    list.innerHTML = rows.map((a, i) => {
      const g = a.grade_peg;
      const has = a.dev_bp != null;
      const p = has ? pos(a.dev_bp) : 50;
      const barL = Math.min(50, p), barW = Math.abs(p - 50);
      const ticks = [-100, -50, 50, 100]
        .map((b) => `<i class="gtick" style="left:${pos(b)}%"></i>`).join("");
      return `<li class="grow grow-asset">
        <span class="gsym-cell">${icons ? iconCell(a) : ""}<button type="button" class="gsym sym-btn"
          data-i="${i}" aria-expanded="false"
          aria-label="${esc(a.symbol)} 발행사 개요 열기">${esc(a.symbol)}</button>${krSet.has(a.id)
            ? `<span class="gkr" title="발행잔액 상위 16종 밖이지만 국내 원화마켓에 상장돼 있어 함께 표시(BTC·USDT 마켓만 있는 종목은 제외)">국내</span>` : ""}</span>
        <span class="gstrip" role="img" aria-label="${a.symbol} 페그 편차 ${has ? signed(a.dev_bp, 1) + "bp" : "측정 불가"}">
          <i class="gband"></i>${ticks}<i class="gdatum"></i>
          <i class="gbar is-${g}" style="left:50%;width:0" data-l="${barL}" data-w="${barW}"></i>
          <i class="gmark is-${g}" style="left:50%" data-p="${p}"></i>
        </span>
        <span class="gval t-${g}${has ? "" : " na"}">${has ? signed(a.dev_bp, 1) : "—"}</span>
      </li>`;
    }).join("");

    // 페그선에서 실제 위치로 퍼져나가는 로딩 동작
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const marks = list.querySelectorAll(".gmark");
    const bars = list.querySelectorAll(".gbar");
    const place = (i) => {
      marks[i].style.left = marks[i].dataset.p + "%";
      bars[i].style.left = bars[i].dataset.l + "%";
      bars[i].style.width = bars[i].dataset.w + "%";
    };
    if (reduce) { marks.forEach((_, i) => place(i)); }
    else requestAnimationFrame(() => marks.forEach((_, i) => setTimeout(() => place(i), 60 + i * 45)));

    // 핵심 문장 — 허용 구간 안 종목 수와 가장 크게 벗어난 종목
    const measured = rows.filter((a) => a.dev_bp != null);
    if (measured.length) {
      const inBand = measured.filter((a) => Math.abs(a.dev_bp) < d.meta.thresholds.peg_watch_bp).length;
      const worst = measured.reduce((x, y) => (Math.abs(y.dev_bp) > Math.abs(x.dev_bp) ? y : x));
      setLead("gauge",
        `USD 페그 ${measured.length}종(발행잔액 상위${krExtra.length ? ` + 국내 상장 ${krExtra.length}종` : ""}) 중 ${bold(inBand + "종")}이 허용 구간(±${d.meta.thresholds.peg_watch_bp}bp) 안에 있습니다.`
        + (Math.abs(worst.dev_bp) >= d.meta.thresholds.peg_watch_bp
          ? ` 가장 크게 벗어난 종목은 ${bold(worst.symbol)}(${esc(signed(worst.dev_bp, 1))}bp)입니다.` : ""));
    }

    // [B] 가격 출처와 기준시각
    const basis = d.meta.price_basis
      || "DefiLlama 가격 오라클(다중 소스 집계, 단일 거래소 체결가 아님)";
    $("#gauge-basis").textContent =
      `가격 출처: ${basis} · 기준시각: ${fmtTime(d.meta.generated_at)}`;

    // [C] 계기판에서 빠진 비USD 페그 종목 안내
    const nonUsd = d.assets.filter((a) => a.peg_currency !== "USD");
    const el = $("#gauge-nonusd");
    if (nonUsd.length) {
      const curs = [...new Set(nonUsd.map((a) => a.peg_currency))].slice(0, 3).join("·");
      el.textContent = `${curs} 등 비USD 페그 ${nonUsd.length}종은 제외 — 아래 발행 구조 › 페그 통화별 패널 참고`;
      el.hidden = false;
    } else {
      el.hidden = true;
    }

    // [D] 편차 계산에서 빠진 이자부 상품 안내 — 어떤 종목이 왜 빠졌는지 밝힌다
    const yb = (d.yield_bearing && d.yield_bearing.length)
      ? d.yield_bearing
      : d.assets.filter(isYieldBearing);
    const ybEl = $("#gauge-yield");
    if (ybEl) {
      if (yb.length) {
        const syms = yb.slice(0, 6).map((a) => a.symbol).join("·");
        ybEl.textContent =
          `이번 수집분에서 제외된 이자부 상품 ${yb.length}종: ${syms}`
          + " — 이자가 토큰 가격에 누적되는 구조라 $1이 목표가가 아닙니다. 위 종목별 현황 표에서 편차가 “—”로 표시됩니다.";
        ybEl.hidden = false;
      } else {
        ybEl.hidden = true;
      }
    }
  }

  // ── 감시목록 (원화·엔화 스테이블코인) ──────────────────
  // ETL(etl/watchlist.json)이 시총 하한과 무관하게 골라 준 종목. 편차는 자기
  // 통화 기준(dev_bp_local)이고 등급 허용폭은 meta 의 peg_watch_bp/peg_breach_bp.
  let WATCH_ROWS = [];

  const chainMix = (a) => {
    const ch = a.chains || [];
    const tot = ch.reduce((s, c) => s + (c.amount || 0), 0);
    if (!tot) return "";
    const top = ch.slice(0, 4).map((c) => `${c.chain} ${Math.round(c.amount / tot * 100)}%`);
    const rest = (a.chain_count || ch.length) - top.length;
    return top.join(" · ") + (rest > 0 ? ` 외 ${rest}` : "");
  };

  // 감시목록 편차의 가격 출처 설명. 출처가 둘이면 중간값 기준이고, 출처별 편차를 함께 보인다.
  // (예: " · DefiLlama −3.2 / CoinGecko −27.4bp 중간값, 두 출처 차이 24.2bp")
  const watchSrcTxt = (a) => {
    const by = a.dev_bp_local_by_source || {};
    const ks = Object.keys(by).filter((k) => by[k] != null);
    if (ks.length < 2) return ks.length === 1 ? ` · ${ks[0]} 가격 1곳` : "";
    return ` · ${ks.map((k) => `${k} ${signed(by[k], 1)}`).join(" / ")}bp 중간값`
      + (a.price_spread_bp != null ? `, 두 출처 차이 ${a.price_spread_bp}bp` : "")
      + (a.price_quality === "degraded" ? " — 출처끼리 어긋나 관측 신뢰도 낮음" : "");
  };

  function renderWatchlist(d) {
    const w = d.watchlist;
    const wrap = $("#watch-wrap");
    const tb = $("#tbl-watch");
    if (!w || !w.rows || !w.rows.length) {
      if (wrap) wrap.hidden = true;
      if (tb) tb.hidden = true;
      WATCH_ROWS = [];
      return;
    }
    const m = w.meta || {};
    const rows = w.rows;
    WATCH_ROWS = rows;
    const pos = (bp) => 50 + (clamp(bp, -SCALE_BP, SCALE_BP) / SCALE_BP) * 50;
    const icons = hasIcons(rows);
    const list = $("#watch-gauge");
    list.classList.toggle("has-icons", icons);
    const wb = m.peg_watch_bp ?? 75;
    const band = `<i class="gband gband-fx" style="left:${pos(-wb)}%;width:${pos(wb) - pos(-wb)}%"></i>`;

    list.innerHTML = rows.map((a, i) => {
      const ok = a.status === "ok";
      const dev = ok ? a.dev_bp_local : null;
      const has = dev != null;
      const thin = a.price_reliability === "low";
      const g = ok ? (a.grade_peg_local || "unknown") : "unknown";
      const p = has ? pos(dev) : 50;
      const barL = Math.min(50, p), barW = Math.abs(p - 50);
      const ticks = [-100, -50, 50, 100].map((b) => `<i class="gtick" style="left:${pos(b)}%"></i>`).join("");
      const label = has
        ? `${a.symbol} 자기 통화 기준 페그 편차 ${signed(dev, 1)}bp${thin ? " (저유동 — 등급 미부여)" : ""}`
        : `${a.symbol} ${ok ? "편차 측정 불가" : "원 데이터에 없음"}`;
      return `<li class="grow grow-asset grow-watch">
        <span class="gsym-cell">${icons ? iconCell(a) : ""}<button type="button" class="gsym sym-btn"
          data-i="${i}" aria-expanded="false"
          aria-label="${esc(a.symbol)} 발행사 개요 열기">${esc(a.symbol)}</button><span class="gcur">${esc(a.peg_currency)}</span></span>
        <span class="gstrip" role="img" aria-label="${esc(label)}">
          ${band}${ticks}<i class="gdatum"></i>
          ${has ? `<i class="gbar is-${g}" style="left:${barL}%;width:${barW}%"></i>
          <i class="gmark is-${g}${thin ? " hollow" : ""}" style="left:${p}%"></i>` : ""}
        </span>
        <span class="gval t-${g}${has ? "" : " na"}"${thin ? ' title="유통액이 작아 가격 신뢰도가 낮습니다 — 등급 미부여"' : ""}>${
          has ? signed(dev, 1) + (thin ? "*" : "") : ok ? "—" : "미수집"}</span>
      </li>`;
    }).join("");

    const fx = m.fx_rates || {};
    const fxTxt = Object.keys(fx).filter((c) => rows.some((r) => r.peg_currency === c))
      .map((c) => `USD/${c} ${Number(fx[c]).toLocaleString("en-US", { maximumFractionDigits: 2 })}`).join(" · ");
    const ocSyms = rows.filter((r) => r.supply_basis === "onchain").map((r) => r.symbol);
    $("#watch-basis").textContent =
      `가격: DefiLlama · 환율: Frankfurter 기준환율${m.fx_date ? " (" + m.fx_date + ")" : ""}${fxTxt ? " " + fxTxt : ""}`
      + (ocSyms.length ? ` · 발행잔액: ${ocSyms.join("·")} 발행사 공식 컨트랙트` : "")
      + ` · 주의 ±${wb}bp · 경보 ±${m.peg_breach_bp ?? 150}bp`;

    const notes = [];
    rows.forEach((a) => {
      if (a.status !== "ok") notes.push(`<li><strong>${esc(a.symbol)}</strong> — 원 데이터(DefiLlama)에서 찾지 못했습니다. ${esc(a.status_note || "")}</li>`);
      // 발행사 공식 컨트랙트 totalSupply 대조 결과(ETL etl/onchain_supply.py)
      const oc = a.onchain;
      if (oc && a.status === "ok") {
        const cur = a.peg_currency;
        const when = fmtTime(oc.checked_at);
        const link = oc.source_url ? ` <a href="${esc(oc.source_url)}" target="_blank" rel="noopener">주소 근거</a>` : "";
        let t;
        if (oc.complete && a.supply_basis === "onchain") {
          const dl = a.circulating_defillama;
          const heldTxt = oc.issuer_held ? ` — 발행된 토큰 ${localAmt(oc.total_supply, cur)}에서 발행사 보관 지갑(발행 대기·상환 접수) ${localAmt(oc.issuer_held, cur)}를 뺀 값` : "";
          t = `발행잔액은 발행사 공식 컨트랙트 ${oc.chain_total}개 체인에서 직접 읽은 유통량 ${localAmt(oc.total, cur)}입니다${heldTxt}(${when} 조회).`
            + (oc.verdict === "match" ? " 원 데이터(DefiLlama)와 1% 안에서 일치합니다."
              : ` 원 데이터(DefiLlama) ${localAmt(dl, cur)}는 같은 체인 기준 ${oc.ratio ? oc.ratio.toLocaleString("ko-KR") + "배 작게" : "다르게"} 잡혀 참고로만 둡니다.`)
            + (a.chg_30d == null ? " 증감률은 공식값 이력이 30일 쌓일 때까지 일부만 표시합니다." : "");
        } else if (oc.total != null) {
          t = `발행사 공식 컨트랙트를 ${oc.chain_total}개 체인 중 ${oc.ok_chains}곳만 읽어(${when}) 표시는 원 데이터(DefiLlama) 기준입니다. 읽은 체인 합계 ${localAmt(oc.total, cur)}, 같은 체인 원 데이터 ${localAmt(oc.defillama_same_chains, cur)}.`;
        } else {
          t = `발행사 공식 컨트랙트를 이번 회차에 읽지 못해(${when}) 표시는 원 데이터(DefiLlama) 기준입니다.`;
        }
        notes.push(`<li><strong>${esc(a.symbol)}</strong> — ${esc(t)}${link}</li>`);
      }
      if (a.data_caveat) notes.push(`<li><strong>${esc(a.symbol)}</strong> — ${esc(a.data_caveat)}</li>`);
      else if (a.status_note && a.status === "ok") notes.push(`<li><strong>${esc(a.symbol)}</strong> — ${esc(a.status_note)}</li>`);
    });
    if (rows.some((a) => a.price_reliability === "low"))
      notes.push(`<li>* 유통액 $${usdR(m.min_reliable_mcap_usd ?? 1e6)} 미만 — 가격이 시장에서 매겨진 값인지 믿기 어려워 등급을 매기지 않습니다.</li>`);
    const nEl = $("#watch-notes");
    nEl.innerHTML = notes.join("");
    nEl.hidden = !notes.length;
    wrap.hidden = false;

    // 종목별 현황 표 맨 아래 묶음
    tb.innerHTML = `<tr class="tgroup"><th colspan="10" scope="rowgroup">감시목록 — 발행잔액 하한 미만이어도 항상 표시 · 편차는 자기 통화 기준</th></tr>`
      + rows.map((a, i) => {
        const ok = a.status === "ok";
        const g = ok ? (a.grade_peg_local || "unknown") : "unknown";
        const thin = a.price_reliability === "low";
        return `<tr>
        <td><span class="tsym-cell">${icons ? iconCell(a) : ""}<button type="button" class="tsym sym-btn"
            data-i="${i}" aria-expanded="false"
            aria-label="${esc(a.symbol)} 발행사 개요 열기">${esc(a.symbol)}</button><span class="tname">${esc(a.name || a.label || "")}</span></span></td>
        <td class="td-ex">${krLogos(krKey(a))}</td>
        <td>${ok ? esc(a.mechanism_ko) : "—"}</td>
        <td>${esc(a.peg_currency)}</td>
        <td class="num" title="${ok ? esc(localAmt(a.circulating, a.peg_currency)
          + (a.supply_basis === "onchain" ? " · 발행사 공식 컨트랙트 totalSupply 기준" : "")) : ""}">${ok ? "$" + usdC(a.mcap_usd) + wonSub(a.mcap_usd) : "—"}</td>
        <td class="num">${ok ? shareTxt(a.share, a.mcap_usd) : "—"}</td>
        <td class="num t-${g}" title="${esc(thin ? "유통액이 작아 가격 신뢰도가 낮습니다 — 등급 미부여"
          : ok ? ("자기 통화 기준 편차" + watchSrcTxt(a)) : "")}">${
          ok && a.dev_bp_local != null ? signed(a.dev_bp_local, 1) + (thin ? "*" : "") : "—"}</td>
        <td class="num">${ok ? signed(a.chg_7d, 1, "%") : "—"}</td>
        <td class="num t-${ok ? a.grade_redemption : "unknown"}">${ok ? signed(a.chg_30d, 1, "%") : "—"}</td>
        <td><span class="pill is-${a.grade} t-${a.grade}">${ok ? GRADE_KO[a.grade] : "미수집"}</span></td>
      </tr>`;
      }).join("");
    tb.hidden = false;
  }

  // ── 종목 개요 패널 (호버 / 탭 / 키보드) ───────────────────
  // 계기판 행과 "종목별 현황" 표 행이 같은 패널·같은 규칙을 쓴다. 여는 조건과
  // 위치 보정은 전부 여기 한 곳에만 있고, 붙는 자리마다 bindAssetPop 으로
  // "무엇을 트리거로 볼지 / 어떤 데이터를 보여줄지"만 달리 넘긴다.
  //
  // 호버가 되는 기기인지의 판정 기준은 CSS 와 같은 질의문을 쓴다.
  // (style.css 의 @media (hover: hover) and (pointer: fine) 블록과 짝)
  const HOVER_MQ = "(hover: hover) and (pointer: fine)";
  const POP_TRIG = ".sym-btn"; // 개요를 여는 버튼 (계기판·표 공용)
  const canHover = () => matchMedia(HOVER_MQ).matches;

  // 개요는 화면 전체에서 한 번에 하나만 열린다.
  const POP = { trig: null, anchor: null, pinned: false, raf: 0, bound: false };

  function popPlace() {
    const pop = $("#asset-pop");
    if (!pop || !POP.trig) return;
    const r = (POP.anchor || POP.trig).getBoundingClientRect();
    const p = pop.getBoundingClientRect();
    const M = 8; // 화면 가장자리 여백
    // 기본은 행 아래쪽. 아래가 모자라면 위로 뒤집고, 그래도 넘치면 화면 안으로 민다.
    let top = r.bottom + 6;
    if (top + p.height > window.innerHeight - M) top = r.top - p.height - 6;
    top = clamp(top, M, Math.max(M, window.innerHeight - p.height - M));
    let left = r.left + 12;
    left = clamp(left, M, Math.max(M, window.innerWidth - p.width - M));
    pop.style.top = top + "px";
    pop.style.left = left + "px";
  }

  function popClose() {
    const pop = $("#asset-pop");
    if (!POP.trig) return;
    POP.trig.setAttribute("aria-expanded", "false");
    POP.trig.removeAttribute("aria-describedby");
    POP.trig = null; POP.anchor = null; POP.pinned = false;
    if (pop) pop.hidden = true;
  }

  function popOpen(trig, a, anchor, pin) {
    const pop = $("#asset-pop");
    if (!pop || !a) return;
    if (POP.trig && POP.trig !== trig) popClose();
    $("#ap-sym").textContent = a.symbol || "—";
    $("#ap-name").textContent = a.name || "";
    $("#ap-issuer").textContent = a.issuer || "확인 필요";
    $("#ap-country").textContent = a.issuer_country || "확인 필요";
    $("#ap-mcap").textContent = "$" + usd(a.mcap_usd);
    $("#ap-share").textContent = a.share != null ? a.share.toFixed(2) + "%" : "—";
    // 감시목록 행에만 있는 값: 자기 통화 가격·편차와 체인별 분포
    const isW = a.watch_key != null;
    const setOpt = (id, text) => {
      const show = isW && text;
      $("#" + id).textContent = text || "—";
      $("#" + id).hidden = !show;
      $("#" + id + "-k").hidden = !show;
    };
    if (isW) {
      $("#ap-mcap").textContent = "$" + usdC(a.mcap_usd) + " (" + localAmt(a.circulating, a.peg_currency) + ")";
      $("#ap-share").textContent = shareTxt(a.share, a.mcap_usd);
    }
    setOpt("ap-peg", isW && a.price_local != null
      ? `${(CUR_SIGN[a.peg_currency] || "")}${a.price_local.toFixed(4)} (${signed(a.dev_bp_local, 1)}bp)`
        + watchSrcTxt(a)
      : "");
    setOpt("ap-chain", isW ? chainMix(a) : "");
    {
      const kr = krText(krKey(a));
      $("#ap-kr").textContent = kr || "—";
      $("#ap-kr").hidden = $("#ap-kr-k").hidden = !kr;
    }
    const noteTxt = [a.issuer_note, isW ? a.data_caveat : ""].filter(Boolean).join(" ");
    const note = $("#ap-note");
    note.textContent = noteTxt;
    note.hidden = !noteTxt;

    pop.hidden = false;
    trig.setAttribute("aria-expanded", "true");
    trig.setAttribute("aria-describedby", "asset-pop");
    POP.trig = trig; POP.anchor = anchor || trig; POP.pinned = !!pin;
    popPlace();
  }

  // container 안의 트리거들에 개요를 붙인다. resolve(트리거)는 보여줄 종목
  // 데이터를, anchorOf(트리거)는 패널을 붙일 기준 요소를 돌려준다.
  // container 자체에 위임하므로 안쪽 내용을 다시 그려도 다시 걸 필요가 없다.
  function bindAssetPop(container, resolve, anchorOf) {
    if (!container) return;
    const trigOf = (e) => (e.target.closest ? e.target.closest(POP_TRIG) : null);
    const openFrom = (trig, pin) =>
      popOpen(trig, resolve(trig), anchorOf ? anchorOf(trig) : trig, pin);

    // 데스크톱: 커서를 올리면 뜨고 벗어나면 사라진다.
    container.addEventListener("pointerover", (e) => {
      if (!canHover() || e.pointerType === "touch" || POP.pinned) return;
      const trig = trigOf(e);
      if (trig && trig !== POP.trig) openFrom(trig, false);
    });
    container.addEventListener("pointerout", (e) => {
      if (!canHover() || e.pointerType === "touch" || POP.pinned) return;
      const trig = trigOf(e);
      if (trig && !trig.contains(e.relatedTarget)) popClose();
    });

    // 터치 기기: 탭하면 열리고, 같은 행을 다시 탭하면 닫힌다.
    // 데스크톱에서도 클릭하면 고정되어 커서가 벗어나도 남는다.
    container.addEventListener("click", (e) => {
      const trig = trigOf(e);
      if (!trig) return;
      if (POP.trig === trig && (POP.pinned || !canHover())) popClose();
      else openFrom(trig, true);
    });

    // 키보드: Tab 으로 포커스가 오면 열린다. (닫기는 Escape 와 focusout)
    container.addEventListener("focusin", (e) => {
      const trig = trigOf(e);
      if (trig && trig !== POP.trig && trig.matches(":focus-visible")) openFrom(trig, false);
    });
    container.addEventListener("focusout", (e) => {
      if (POP.pinned) return;
      if (trigOf(e) === POP.trig) popClose();
    });
  }

  function initAssetPop() {
    if (POP.bound) return;
    POP.bound = true;

    const reposition = () => {
      if (!POP.trig || POP.raf) return;
      POP.raf = requestAnimationFrame(() => { POP.raf = 0; popPlace(); });
    };

    // Escape 로 닫는다. 여기서 트리거에 focus() 를 다시 주면 focusin 이 그대로
    // 되받아 개요를 다시 열어버린다. 키보드로 연 경우엔 이미 트리거가 포커스를
    // 갖고 있으니 되돌릴 것도 없다 — 닫기만 한다.
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && POP.trig) popClose();
    });

    // 다른 곳을 탭/클릭하면 닫는다.
    document.addEventListener("pointerdown", (e) => {
      const pop = $("#asset-pop");
      if (!POP.trig) return;
      if (e.target.closest && e.target.closest(POP_TRIG)) return;
      if (pop && pop.contains(e.target)) return;
      popClose();
    });

    // 표는 가로로 따로 스크롤되므로 창 스크롤만 봐서는 안 된다(capture).
    addEventListener("scroll", reposition, { passive: true, capture: true });
    addEventListener("resize", reposition);

    bindAssetPop($("#gauge-list"), (t) => GAUGE_ROWS[Number(t.dataset.i)], (t) => t.closest("li"));
    bindAssetPop($("#tbl tbody"), (t) => TABLE_ROWS[Number(t.dataset.i)], null);
    bindAssetPop($("#watch-gauge"), (t) => WATCH_ROWS[Number(t.dataset.i)], (t) => t.closest("li"));
    bindAssetPop($("#tbl-watch"), (t) => WATCH_ROWS[Number(t.dataset.i)], null);
  }

  // ── SVG 라인차트 ────────────────────────────────────────
  // 넓은 화면일수록 세로를 키운다. viewBox 비율이 곧 화면 크기가 된다.
  function chartHeight() {
    const w = window.innerWidth;
    if (w >= 1400) return 300;
    if (w >= 1100) return 250;
    if (w >= 760) return 200;
    return 170;
  }

  const fullDate = (t) => new Date(t * 1000).toLocaleDateString("ko-KR", {
    year: "numeric", month: "2-digit", day: "2-digit",
  });

  const CHART_SYNC = {}; // 커서를 함께 움직이는 차트 묶음(이름 → 요소 목록)

  // 툴팁은 화면 전체에서 한 번에 하나만 남긴다(같은 sync 묶음은 예외).
  function hideChartTip(plot) {
    const tip = plot.querySelector(".ch-tip");
    if (!tip || tip.hidden) return;
    tip.hidden = true;
    plot.querySelectorAll(".ch-cross,.ch-dot").forEach((n) => { n.style.opacity = 0; });
  }

  // 차트 밖을 탭/클릭하면 닫는다. 차트를 다시 그려도 중복 등록되지 않게 한 번만 건다.
  let tipDismissBound = false;
  function bindTipDismiss() {
    if (tipDismissBound) return;
    tipDismissBound = true;
    document.addEventListener("pointerdown", (e) => {
      const inPlot = e.target.closest ? e.target.closest(".chart-plot") : null;
      const keep = new Set(inPlot ? [inPlot] : []);
      if (inPlot) Object.values(CHART_SYNC).forEach((g) => { if (g.includes(inPlot)) g.forEach((x) => keep.add(x)); });
      document.querySelectorAll(".chart-plot").forEach((p) => {
        if (!keep.has(p)) hideChartTip(p);
      });
    });
  }

  // 차트 타이포·선 굵기는 여기 상수 하나로 모든 차트가 같이 간다.
  // lineChart 를 쓰는 차트(발행잔액·순증감률·프리미엄 등)는
  // 전부 이 값을 그대로 따르므로, 통일하려면 여기만 고치면 된다.
  const AX_BASE = 520;          // 세로/가로 비율 기준 폭 (아래 REF 참고)
  const AX_SIZE = 12.5;         // 축 라벨 크기 (CSS 픽셀)
  const AX_CHAR = AX_SIZE * 0.62; // 모노스페이스 한 글자 폭 어림값
  const LINE_W = 2.2;           // 데이터 선 굵기
  const LAST_R = 3.6;           // 마지막 데이터 점 반지름

  // viewBox 를 실제 그려지는 폭에 맞춘다. 예전처럼 520 으로 고정해두면 SVG 가
  // 컨테이너 폭에 맞춰 통째로 늘어나기 때문에, 같은 9px·1.6px 를 써도 좁은
  // 2단 차트와 가로 전폭 차트의 글씨·선 굵기가 두 배 가까이 벌어진다. 폭을
  // 실측해 넣으면 viewBox 한 칸이 곧 1 CSS 픽셀이라 여섯 차트가 같은 굵기로
  // 그려진다. 세로 비율은 예전 그대로 유지한다(H = W × 기준높이 / 520).
  function drawChart(el) {
    const st = el._chart;
    if (!st) return;
    let w = Math.round(el.clientWidth);
    if (!w) {
      // 숨은 탭 안이라 폭이 없다. ResizeObserver 가 있으면 탭이 열려 폭이
      // 생기는 순간 다시 불러 주므로 그때 제대로 그린다. (없는 브라우저에서만
      // 기준 폭으로 미리 그려 둔다 — 예전처럼 컨테이너에 맞춰 늘어난다.)
      if (chartRO) return;
      w = AX_BASE;
    }
    if (w === st.w) return;
    st.w = w;
    paintChart(el, st.pts, st.opts, w);
  }

  const chartRO = typeof ResizeObserver === "function"
    ? new ResizeObserver((es) => es.forEach((e) => drawChart(e.target)))
    : null;

  // 숨은 탭 안의 차트는 폭이 0이라 그릴 수 없다. 탭이 열려 폭이 생기는 순간과
  // 창 크기가 바뀌는 순간을 ResizeObserver 가 잡아 같은 자리에서 다시 그린다.
  function lineChart(el, pts, opts) {
    if (!pts || pts.length < 2) {
      el._chart = null;
      el.innerHTML = `<p class="chart-empty">${esc((opts && opts.empty) || "표시할 시계열이 없습니다.")}</p>`;
      return;
    }
    el._chart = { pts, opts, w: 0 };
    if (chartRO && !el._chartObserved) { el._chartObserved = true; chartRO.observe(el); }
    drawChart(el);
  }

  // 그라데이션 채움은 한 페이지에 여러 차트가 있어도 서로 물리지 않게
  // id 를 하나씩 새로 딴다.
  let gradSeq = 0;

  function paintChart(el, pts, opts, W) {
    // 세로는 폭에 비례해 잡는다(AX_BASE 주석 참고). 다만 발행 현황 탭의 차트는
    // 카드 전폭을 혼자 쓰기 때문에 비례만 따르면 1400px 화면에서 1000px 가 넘게
    // 솟는다. hMin/hMax 를 주는 차트만 그 범위로 눌러 4:1 안팎을 유지한다.
    let H = Math.round(W * (opts.height || 170) / AX_BASE);
    // 좁은 화면에서 비례만 따르면 2단 차트가 110px 안팎으로 납작해진다.
    H = Math.max(H, opts.hMin || 160);
    if (opts.hMax) H = Math.min(H, opts.hMax);
    const mt = 12, mb = 26;
    const xs = pts.map((p) => p.t), ys = pts.map((p) => p.v);
    let y0 = Math.min(...ys), y1 = Math.max(...ys);
    if (opts.zero) { y0 = Math.min(y0, 0); y1 = Math.max(y1, 0); }
    const padY = (y1 - y0) * 0.12 || 1;
    y0 -= padY; y1 += padY;
    const x0 = Math.min(...xs), x1 = Math.max(...xs);

    // 눈금값과 최신값 라벨을 먼저 만들어 두고, 그 글자 폭만큼 좌우 여백을 잡는다.
    // 축 글씨가 커진 만큼 고정 여백(46/8)으로는 라벨이 잘리기 때문이다.
    const gy = [y0 + (y1 - y0) * 0.08, (y0 + y1) / 2, y1 - (y1 - y0) * 0.08];
    const gLab = gy.map((v) => opts.fmt(v));
    const last = pts[pts.length - 1];
    const lastLab = opts.fmt(last.v);
    const ml = clamp(Math.max(...gLab.map((s) => s.length)) * AX_CHAR + 10, 40, 130);
    const mr = clamp(lastLab.length * AX_CHAR + 14, 14, 140);

    const X = (t) => ml + ((t - x0) / (x1 - x0 || 1)) * (W - ml - mr);
    const Y = (v) => mt + (1 - (v - y0) / (y1 - y0 || 1)) * (H - mt - mb);

    const line = pts.map((p, i) => (i ? "L" : "M") + X(p.t).toFixed(1) + " " + Y(p.v).toFixed(1)).join(" ");
    const base = opts.zero ? Y(0) : H - mb;
    const area = line + ` L${X(x1).toFixed(1)} ${base.toFixed(1)} L${X(x0).toFixed(1)} ${base.toFixed(1)} Z`;

    const grid = gy.map((v, i) => `<line x1="${ml}" x2="${W - mr}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" stroke="var(--rule-soft)"/>
      <text x="${(ml - 7).toFixed(1)}" y="${(Y(v) + AX_SIZE * 0.35).toFixed(1)}" text-anchor="end" class="ax">${esc(gLab[i])}</text>`).join("");

    const zeroLine = opts.zero
      ? `<line x1="${ml}" x2="${W - mr}" y1="${Y(0).toFixed(1)}" y2="${Y(0).toFixed(1)}" stroke="var(--ink)" stroke-opacity=".5" stroke-width="1.6"/>` : "";

    // x축 눈금. 기간이 짧으면(약 5개월 미만) "26년 10월"만 세 번 겹쳐 찍히던
    // 문제가 있어 월/일로 바꾸고, 같은 글자나 서로 겹치는 눈금은 뺀다.
    const shortSpan = (x1 - x0) < 150 * 86400;
    const tick = (t) => shortSpan
      ? (() => { const d = new Date(t * 1000); return `${d.getMonth() + 1}/${d.getDate()}`; })()
      : new Date(t * 1000).toLocaleDateString("ko-KR", { year: "2-digit", month: "short" });
    const cand = [
      { p: pts[0], a: "start" },
      { p: pts[Math.floor(pts.length / 2)], a: "middle" },
      { p: pts[pts.length - 1], a: "end" },
    ].map((c) => ({ ...c, s: tick(c.p.t), x: X(c.p.t) }));
    const lw = (s) => s.length * AX_SIZE * 0.9; // 한글 섞인 라벨 폭 어림값
    const keep = [cand[0], cand[2]];
    const mid = cand[1];
    if (mid.s !== cand[0].s && mid.s !== cand[2].s &&
        mid.x - lw(mid.s) / 2 > cand[0].x + lw(cand[0].s) + 6 &&
        mid.x + lw(mid.s) / 2 < cand[2].x - lw(cand[2].s) - 6) keep.splice(1, 0, mid);
    if (cand[2].s === cand[0].s || cand[2].x - lw(cand[2].s) < cand[0].x + lw(cand[0].s) + 6) {
      keep.splice(keep.indexOf(cand[0]), 1);
    }
    const xt = keep.map((c) =>
      `<text x="${c.x.toFixed(1)}" y="${H - 8}" text-anchor="${c.a}" class="ax">${esc(c.s)}</text>`).join("");

    // 마지막 점 옆에 최신값을 그대로 붙인다. 축을 훑지 않아도 지금 값이 읽힌다.
    const lx = X(last.t), ly = Y(last.v);
    const lty = clamp(ly + AX_SIZE * 0.35, mt + AX_SIZE * 0.8, H - mb - 2);
    const lastTag =
      `<circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="${LAST_R}" fill="${opts.color}"/>
       <text x="${(lx + LAST_R + 4).toFixed(1)}" y="${lty.toFixed(1)}" class="ax ax-last"
         style="fill:${opts.color}">${esc(lastLab)}</text>`;

    const cross = opts.interactive
      ? `<line class="ch-cross" x1="0" x2="0" y1="${mt}" y2="${H - mb}" stroke="var(--ink)" stroke-opacity=".45" stroke-dasharray="2 2"/>
         <circle class="ch-dot" cx="0" cy="0" r="3.6" fill="${opts.color}" stroke="var(--card)" stroke-width="1.4"/>` : "";

    // 위쪽이 진하고 아래로 갈수록 옅어지는 세로 그라데이션. 켜는 차트만 켠다
    // (발행 현황 탭의 두 차트). 나머지 차트는 예전처럼 균일한 옅은 채움이다.
    let defs = "", areaFill = `fill="${opts.color}" fill-opacity=".1"`;
    if (opts.fillGradient) {
      const gid = "chfill" + (++gradSeq);
      defs = `<defs><linearGradient id="${gid}" gradientUnits="userSpaceOnUse"
          x1="0" y1="${mt}" x2="0" y2="${(H - mb).toFixed(1)}">
        <stop offset="0" stop-color="${opts.color}" stop-opacity=".42"/>
        <stop offset=".55" stop-color="${opts.color}" stop-opacity=".16"/>
        <stop offset="1" stop-color="${opts.color}" stop-opacity=".03"/>
      </linearGradient></defs>`;
      areaFill = `fill="url(#${gid})"`;
    }

    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img"
        aria-label="${opts.label}. 최근값 ${esc(lastLab)}">
      <style>.ax{font-family:var(--mono);font-size:${AX_SIZE}px;font-weight:600;fill:var(--ink)}
        .ax-last{letter-spacing:-.02em}
        .ch-cross,.ch-dot{opacity:0;pointer-events:none}</style>
      ${defs}${grid}${zeroLine}
      <path d="${area}" ${areaFill}/>
      <path d="${line}" fill="none" stroke="${opts.color}" stroke-width="${LINE_W}" stroke-linejoin="round" stroke-linecap="round"/>
      ${lastTag}
      ${xt}${cross}
    </svg>${opts.interactive ? '<div class="ch-tip" hidden></div>' : ""}`;

    if (!opts.interactive) return;

    // ── 크로스헤어 툴팁 ──
    // 데스크톱은 커서 이동으로, 터치 기기는 탭·드래그로 같은 값을 읽는다.
    const svg = el.querySelector("svg");
    const cLine = svg.querySelector(".ch-cross");
    const cDot = svg.querySelector(".ch-dot");
    const tip = el.querySelector(".ch-tip");

    // 같은 sync 그룹의 차트끼리는 한쪽에 커서를 올리면 다른 쪽도 같은 날짜를 짚는다.
    const showIdx = (best, fromSync) => {
      const r = svg.getBoundingClientRect();
      if (!r.width) return;
      const p = pts[best], px = X(p.t), py = Y(p.v);

      cLine.setAttribute("x1", px.toFixed(1));
      cLine.setAttribute("x2", px.toFixed(1));
      cLine.style.opacity = 1;
      cDot.setAttribute("cx", px.toFixed(1));
      cDot.setAttribute("cy", py.toFixed(1));
      cDot.style.opacity = 1;

      const rows = opts.tipRows ? opts.tipRows(p) : null;
      tip.innerHTML = `<span class="ch-tip-d">${fullDate(p.t)}</span>` + (rows
        ? rows.map(([k, v, cls]) => `<span class="ch-tip-r${cls ? " " + cls : ""}"><span class="ch-tip-k">${esc(k)}</span><span class="ch-tip-v">${esc(v)}</span></span>`).join("")
        : `<span class="ch-tip-v">${opts.fmt(p.v)}</span>`);
      tip.hidden = false;

      // 컨테이너 기준 좌표로 옮기고, 좌우 끝에서 잘리지 않게 민다.
      const box = el.getBoundingClientRect();
      const offX = r.left - box.left, offY = r.top - box.top;
      const half = tip.offsetWidth / 2;
      tip.style.left = clamp((px / W) * r.width + offX, half + 2, box.width - half - 2) + "px";
      tip.style.top = ((py / H) * r.height + offY) + "px";
      if (opts.sync && !fromSync) {
        (CHART_SYNC[opts.sync] || []).forEach((other) => {
          if (other !== el && other._showT) other._showT(p.t);
        });
      }
    };
    const show = (clientX) => {
      const r = svg.getBoundingClientRect();
      if (!r.width) return;
      const vx = ((clientX - r.left) / r.width) * W;
      let best = 0, bd = Infinity;
      for (let i = 0; i < pts.length; i++) {
        const dx = Math.abs(X(pts[i].t) - vx);
        if (dx < bd) { bd = dx; best = i; }
      }
      showIdx(best, false);
    };
    // 다른 차트에서 넘어온 날짜(t)와 가장 가까운 점을 짚는다.
    el._showT = (t) => {
      let best = 0, bd = Infinity;
      for (let i = 0; i < pts.length; i++) {
        const d = Math.abs(pts[i].t - t);
        if (d < bd) { bd = d; best = i; }
      }
      showIdx(best, true);
    };
    if (opts.sync) {
      const g = (CHART_SYNC[opts.sync] = CHART_SYNC[opts.sync] || []);
      if (!g.includes(el)) g.push(el);
    }
    const hideGroup = () => {
      hideChartTip(el);
      if (opts.sync) (CHART_SYNC[opts.sync] || []).forEach((o) => hideChartTip(o));
    };

    svg.addEventListener("pointermove", (e) => show(e.clientX));
    svg.addEventListener("pointerdown", (e) => show(e.clientX));
    // 터치는 손을 떼는 순간 pointerleave 가 따라오므로 마우스일 때만 닫는다.
    // 터치 기기에서는 차트 밖을 탭할 때 bindTipDismiss 가 닫는다.
    svg.addEventListener("pointerleave", (e) => {
      if (e.pointerType !== "touch") hideGroup();
    });
    bindTipDismiss();
  }

  // ── 발행잔액·순증감률 차트 (전체 시장 / 종목별) ──────────
  // metric 은 세그먼트 토글이 고르는 지표다. 두 차트를 동시에 보여주던 것을
  // 한 번에 하나만 보여주는 방식으로 바꿨다 — 드롭다운·툴팁·CSV 는 그대로다.
  const TREND = { opts: [], key: "__all__", chain: "__all__", metric: "total", days: 365 };
  // 체인별 시계열(data/history_chain.json) — 페이지를 먼저 그린 뒤 따로 읽는다.
  // 체인을 고르면 30일 변화는 '상환 압력'이 아니라 '체인 순유출입'이다: 그 체인에서 줄어든
  // 몫은 상환됐을 수도, 다른 체인으로 옮겨졌을 수도(브리지) 있다.
  let CHAIN = null;
  const CHAIN_OTHER = "__other__";
  const chainName = (c) => (c === CHAIN_OTHER ? "기타 체인" : c);
  function unpackChain(s) {
    if (!s || !s.v) return [];
    const out = [];
    s.v.forEach((v, i) => { if (v != null) out.push({ t: s.t0 + i * 86400, v }); });
    return out;
  }
  // 30일 전 같은 날 값과 비교한 변화율(%) — 빈 날이 있어도 날짜로 맞춘다.
  function net30(pts) {
    const by = new Map(pts.map((p) => [p.t, p.v]));
    const out = [];
    pts.forEach((p) => {
      const a = by.get(p.t - 30 * 86400);
      if (a) out.push({ t: p.t, v: Math.round((p.v - a) / a * 100000) / 1000 });
    });
    return out;
  }
  function chainSeries(key, chain) {
    if (!CHAIN) return null;
    if (key === "__all__") return (CHAIN.market || {})[chain] || null;
    const a = (CHAIN.assets || {})[key];
    return (a && a.chains && a.chains[chain]) || null;
  }
  // 표시 기간으로 자른 시계열. 기간은 마지막 관측일 기준으로 센다.
  const inRange = (pts) => {
    if (!TREND.days || !pts || !pts.length) return pts || [];
    const from = pts[pts.length - 1].t - TREND.days * 86400;
    return pts.filter((p) => p.t >= from);
  };
  const isoDate = (t) => new Date(t * 1000).toISOString().slice(0, 10);
  const TREND_COLOR = "var(--accent)";

  function trendOptions(hist) {
    const all = {
      key: "__all__", short: "전체 시장", label: "전체 시장",
      total: hist.total_circulating || [], flow: hist.net_30d_pct || [],
    };
    const each = (hist.series || [])
      .filter((s) => (s.total_circulating || []).length > 1)
      .map((s) => ({
        key: String(s.id || s.symbol),
        short: s.symbol || "",
        label: s.symbol + (s.name ? ` — ${s.name}` : ""),
        total: s.total_circulating || [],
        flow: s.net_30d_pct || [],
      }));
    return [all, ...each];
  }

  function currentTrend() {
    const o = TREND.opts.find((x) => x.key === TREND.key) || TREND.opts[0];
    if (!o || TREND.chain === "__all__" || !CHAIN) return o;
    const total = unpackChain(chainSeries(o.key, TREND.chain));
    const nm = chainName(TREND.chain);
    return {
      ...o, chain: TREND.chain, chainLabel: nm,
      short: `${o.short} · ${nm}`, label: `${o.label} · ${nm}`,
      total, flow: net30(total),
    };
  }

  // 카드 머리의 큰 숫자. 지금 고른 종목·지표의 최신값을 그대로 보여준다.
  function renderTrendKpi(o) {
    const flow = TREND.metric === "flow";
    const tag = o.key === "__all__" && !o.chain ? "TOTAL"
      : o.key === "__all__" ? `전체 · ${o.chainLabel}` : (o.short || "").toUpperCase();
    const pts = flow ? o.flow : o.total;
    const last = pts && pts.length ? pts[pts.length - 1] : null;

    $("#tk-label").textContent = `${tag} ${flow ? (o.chain ? "30일 체인 순유출입" : "30일 순증감률") : "발행잔액"}`;
    $("#tk-value").textContent = last
      ? (flow ? signed(last.v, 2, "%") : "$" + usd(last.v))
      : "—";
    // 차트는 DefiLlama 일별 집계라 상단 '총 발행잔액'(현재 시점 종목 합계)과
    // 수치가 조금 다를 수 있다. 같은 이름의 두 숫자를 혼동하지 않게 밝혀 둔다.
    $("#tk-sub").textContent = last
      ? `최근 관측 ${fullDate(last.t)} · ${pts.length}일 시계열` + (flow ? "" : " · 일별 집계 기준")
      : "시계열 없음";
  }

  function renderTrend() {
    const o = currentTrend();
    if (!o) return;
    const whole = o.key === "__all__" && !o.chain;
    const flowName = o.chain ? "30일 체인 순유출입" : "30일 순증감률";
    $("#cap-total").textContent = whole ? "총 발행잔액" : `${o.short} 발행잔액`;
    $("#cap-flow").textContent = whole ? flowName : `${o.short} ${flowName}`;
    $("#seg-flow").textContent = o.chain ? "순유출입" : "순증감률";
    renderChainNote(o);
    renderChainFlow(o);

    // 고르지 않은 쪽은 숨긴다. 숨은 동안에는 폭이 0이라 그려지지 않고,
    // 다시 보이는 순간 ResizeObserver 가 같은 자리에서 그려 준다.
    const flow = TREND.metric === "flow";
    $("#fig-total").hidden = flow;
    $("#fig-flow").hidden = !flow;
    $("#seg-total").setAttribute("aria-pressed", String(!flow));
    $("#seg-flow").setAttribute("aria-pressed", String(flow));
    renderTrendKpi(o);

    const height = chartHeight();
    const box = { height, hMin: 200, hMax: Math.round(height * 1.5) };
    document.querySelectorAll("#trend-range .range-btn").forEach((btn) =>
      btn.setAttribute("aria-pressed", String(Number(btn.dataset.days) === TREND.days)));
    const empty = o.chain
      ? `${o.short.split(" · ")[0]}은(는) ${o.chainLabel}에 따로 받은 시계열이 없습니다 — 이 체인 몫이 $100만 미만이면 '기타 체인'에 들어갑니다.`
      : undefined;
    lineChart($("#chart-total"), inRange(o.total), {
      ...box, color: TREND_COLOR, label: `${o.short} 발행잔액 추이`, interactive: true,
      fillGradient: true, fmt: (v) => "$" + usd(v), empty,
    });
    lineChart($("#chart-flow"), inRange(o.flow), {
      ...box, color: TREND_COLOR, label: `${o.short} ${flowName}`, zero: true, interactive: true,
      fillGradient: true, fmt: (v) => v.toFixed(1) + "%", empty,
    });
  }

  // 내려받기 이름은 CSV·PNG 가 같은 규칙을 쓴다.
  function trendFileName(ext) {
    const o = currentTrend();
    const who = (!o || o.key === "__all__" ? "market" : (TREND.opts.find((x) => x.key === o.key) || o).short)
      + (o && o.chain ? "_" + (o.chain === CHAIN_OTHER ? "other-chains" : o.chain.replace(/\s+/g, "-")) : "");
    const what = ext === "png" ? (TREND.metric === "flow" ? "_net30d" : "_supply") : "";
    return `stablecoin-monitor_${who}${what}_${isoDate(Math.floor(Date.now() / 1000))}.${ext}`;
  }

  function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // 서버를 거치지 않고 브라우저에서 바로 CSV를 만들어 내려받는다.
  // 보이는 차트가 하나뿐이어도 CSV 는 예전처럼 두 열을 다 담는다.
  function downloadTrendCsv() {
    const o = currentTrend();
    if (!o || !o.total.length) return;
    const flowBy = new Map(o.flow.map((p) => [p.t, p.v]));
    const lines = [o.chain
      ? `날짜,${o.short} 발행잔액(USD),30일 체인 순유출입(%)`
      : "날짜,발행잔액(USD),30일 순증감률(%)"];
    o.total.forEach((p) => {
      const f = flowBy.get(p.t);
      lines.push(`${isoDate(p.t)},${p.v},${f == null ? "" : f}`);
    });
    // BOM 을 붙여야 엑셀에서 한글 머리글이 깨지지 않는다.
    saveBlob(new Blob(["﻿" + lines.join("\r\n") + "\r\n"],
      { type: "text/csv;charset=utf-8" }), trendFileName("csv"));
  }

  // 지금 보이는 차트를 PNG 로 굽는다.
  //
  // SVG 를 문서에서 떼어내면 var(--...) 가 풀리지 않는다 — 선 색과 글꼴이
  // 통째로 날아가므로, 직렬화한 뒤 계산된 값으로 바꿔 넣는다. blob: 대신
  // data: URL 을 쓰는 이유는 캔버스 오염(tainted canvas) 없이 확실히
  // toBlob() 까지 가기 위해서다.
  function downloadTrendPng() {
    exportChartPng(TREND.metric === "flow" ? $("#chart-flow") : $("#chart-total"), trendFileName("png"));
  }
  function exportChartPng(host, filename) {
    const svg = host && host.querySelector("svg");
    if (!svg) return;
    const vb = svg.viewBox.baseVal;
    const W = Math.round(vb.width || host.clientWidth || 520);
    const H = Math.round(vb.height || 170);
    if (!W || !H) return;

    const clone = svg.cloneNode(true);
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    clone.setAttribute("width", W);
    clone.setAttribute("height", H);
    const cs = getComputedStyle(document.documentElement);
    const markup = new XMLSerializer().serializeToString(clone)
      .replace(/var\(\s*(--[\w-]+)\s*\)/g, (m, name) => (cs.getPropertyValue(name) || "#000").trim());

    const scale = 2; // 보고서에 붙여도 흐리지 않을 정도
    const img = new Image();
    img.onload = () => {
      const cv = document.createElement("canvas");
      cv.width = W * scale;
      cv.height = H * scale;
      const ctx = cv.getContext("2d");
      ctx.fillStyle = (cs.getPropertyValue("--card") || "#fff").trim();
      ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.drawImage(img, 0, 0, cv.width, cv.height);
      cv.toBlob((b) => { if (b) saveBlob(b, filename); });
    };
    img.onerror = () => console.warn("PNG 변환 실패 — 차트를 이미지로 굽지 못했습니다.");
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(markup);
  }

  // 상단 TOTAL 카드에 30일 변화율과 90일 미니 추이선을 붙인다
  // (rwa.xyz·DefiLlama 의 KPI 카드 방식: 값 + 기간 변화 + 작은 추이).
  // 상승·하락에 초록·빨강을 쓰지 않는다 — 발행 증가가 곧 '좋음'은 아니므로
  // 방향은 화살표 모양으로만 알린다.
  function renderTotalTrend(d, hist) {
    const pts = (hist && hist.total_circulating) || [];
    if (pts.length < 31) return;
    const last = pts[pts.length - 1];
    const ago = pts.filter((p) => p.t <= last.t - 30 * 86400).pop();
    if (!ago) return;
    const chg = (last.v / ago.v - 1) * 100;
    const arrow = chg > 0 ? "▲" : chg < 0 ? "▼" : "■";
    const t = d.totals;
    $("#f-total-s").innerHTML =
      `<span class="delta">${arrow} ${esc(pctTxt(chg, 2))}</span> 30일 · 1일 ${t.net_1d_usd >= 0 ? "+" : "−"}$${esc(usd(Math.abs(t.net_1d_usd)))}`;

    const sp = pts.slice(-90), W = 120, H = 26;
    const ys = sp.map((p) => p.v), lo = Math.min(...ys), hi = Math.max(...ys);
    const path = sp.map((p, i) => `${i ? "L" : "M"}${(i / (sp.length - 1) * W).toFixed(1)} ${(H - 2 - (p.v - lo) / ((hi - lo) || 1) * (H - 4)).toFixed(1)}`).join(" ");
    const fig = $("#f-total").parentElement;
    let svg = fig.querySelector(".spark");
    if (!svg) {
      fig.insertAdjacentHTML("beforeend", `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img"></svg>`);
      svg = fig.querySelector(".spark");
    }
    svg.setAttribute("aria-label", `최근 90일 총 발행잔액 추이, 30일 변화 ${pctTxt(chg, 2)}`);
    svg.innerHTML = `<path d="${path}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`;

    setLead("trend",
      `최근 30일 발행잔액은 $${esc(usd(ago.v))}에서 $${esc(usd(last.v))}로 ${bold(pctTxt(chg, 2))} `
      + (chg >= 0 ? "늘었습니다 — 상환보다 발행이 많았습니다." : "줄었습니다 — 발행보다 상환이 많았습니다."));
  }

  // 체인 드롭다운: 전체 체인 / 상위 체인(점유율) / 기타 체인. 지금 고른 종목에 그 체인
  // 시계열이 없으면 항목을 막는다(‘없음’ 표시).
  function initChains(doc) {
    CHAIN = doc;
    const sel = $("#chain-pick");
    const rows = (doc.meta && doc.meta.chains) || [];
    sel.innerHTML = `<option value="__all__">전체 체인</option>`
      + rows.map((c) => `<option value="${esc(c.chain)}" data-share="${c.share == null ? "" : c.share}">${esc(c.chain)}</option>`).join("")
      + `<option value="${CHAIN_OTHER}">기타 체인</option>`;
    sel.disabled = false;
    syncChainOptions();
  }
  function syncChainOptions() {
    const sel = $("#chain-pick");
    if (!CHAIN || !sel) return;
    [...sel.options].forEach((op) => {
      if (op.value === "__all__") return;
      const has = !!chainSeries(TREND.key, op.value);
      const sh = op.dataset.share;
      const base = op.value === CHAIN_OTHER ? "기타 체인" : op.value + (TREND.key === "__all__" && sh ? ` (${Number(sh).toFixed(1)}%)` : "");
      op.textContent = has ? base : `${base} — 없음`;
      op.disabled = !has;
    });
    if (TREND.chain !== "__all__" && !chainSeries(TREND.key, TREND.chain)) {
      TREND.chain = "__all__";
      sel.value = "__all__";
    }
  }
  function renderChainNote(o) {
    const el = $("#chain-note");
    if (!el) return;
    if (!o.chain || !CHAIN) { el.hidden = true; return; }
    const m = CHAIN.meta || {};
    const s = chainSeries(o.key, o.chain);
    const bits = [
      `체인을 고르면 30일 변화는 '상환 압력'이 아니라 <b>체인 순유출입</b>입니다 — 그 체인에서 줄어든 몫은 발행사에 돌려준 것(상환)일 수도, 다른 체인으로 옮긴 것(브리지)일 수도 있습니다. 상환 경보는 체인을 합친 종목 전체 기준으로만 매깁니다.`,
    ];
    if (o.chain === CHAIN_OTHER) bits.push("기타 체인 = 전체 − 상위 체인 합(계산값).");
    if (s && s.fresh === false) bits.push("오늘 수집에 실패해 전날 받은 값을 보여 줍니다.");
    const gap = (m.dropout_days || {})[o.key === "__all__" ? o.chain : `${(TREND.opts.find((x) => x.key === o.key) || {}).short}·${o.chain}`];
    if (gap) bits.push(`원천에서 하루만 절반 아래로 꺼진 날이 ${gap}일 있습니다(체인 몫 누락 의심, 고치지 않고 그대로 표시).`);
    bits.push(`체인 시계열 기준 ${esc(m.date || "—")} (DefiLlama 체인별 집계).`);
    el.innerHTML = bits.join(" ");
    el.hidden = false;
  }
  // 체인을 고르면 최근 30일 유통량 변화를 발행·소각 / 금고 / 브리지로 나눠 보여 준다(2026-10-16).
  // 값은 ETL(etl/fetch_chain_history.py decompose)이 계산해 시계열에 flow30 으로 붙인다.
  const sUsd = (v) => (v == null ? "—" : (v < 0 ? "−$" : "+$") + usd(Math.abs(v)));
  function renderChainFlow(o) {
    const el = $("#chain-flow");
    if (!el) return;
    const s = o.chain ? chainSeries(o.key, o.chain) : null;
    const f = s && s.flow30;
    if (!f) { el.hidden = true; return; }
    const rows = [
      ["발행사 직접 발행·소각", f.issue, "그 체인에서 발행사가 새로 찍은 양(+)과 상환받아 없앤 양(−)의 차이"],
      ["발행사 금고 방출·회수", f.treasury, "발행해 두고 금고에 묶어 둔 미유통분에서 풀려나온 양(+) 또는 다시 묶인 양(−)"],
      ["브리지 순유입·순유출", f.bridge, `다른 체인에서 들어온 양 ${sUsd(f.bridge_in)} · 다른 체인으로 나간 양 ${sUsd(-f.bridge_out)}`],
    ];
    const max = Math.max(1, ...rows.map((r) => Math.abs(r[1] || 0)), Math.abs(f.dc || 0));
    const bar = (v) => {
      const w = Math.max(0.5, Math.abs(v || 0) / max * 50);
      return `<span class="cf-bar"><span class="cf-axis"></span><span class="cf-fill ${v < 0 ? "neg" : "pos"}" style="${v < 0 ? "right:50%" : "left:50%"};width:${w.toFixed(2)}%"></span></span>`;
    };
    const d = (t) => isoDate(t).slice(5).replace("-", ".");
    const share = f.c1 ? f.bridged_in_stock / f.c1 * 100 : null;
    el.innerHTML = `<p class="cf-h">최근 30일 <b>${esc(o.short)}</b> 유통량 변화 <b class="cf-nw ${f.dc < 0 ? "t-breach" : "t-sound"}">${sUsd(f.dc)}</b>는 어디서 왔나 <span class="cf-d">${esc(d(f.from))} → ${esc(d(f.to))}</span></p>
      <div class="cf-rows">${rows.map(([k, v, tip]) => `<div class="cf-row" title="${esc(tip)}"><span class="cf-k">${esc(k)}</span>${bar(v)}<span class="cf-v ${v < 0 ? "t-breach" : v > 0 ? "t-sound" : ""}">${sUsd(v)}</span></div>`).join("")}</div>
      <p class="cf-foot">지금 이 체인에 다른 체인에서 브리지로 들어와 있는 양 ${f.bridged_in_stock > 0 ? `$${usd(f.bridged_in_stock)}${share != null ? `(유통량의 ${share < 0.1 ? "<0.1" : share.toFixed(1)}%)` : ""}` : "없음"} · 이 체인에서 다른 체인으로 나가 있는 양 $${usd(Math.max(0, f.bridged_out_stock))} · 발행사 금고(미유통) $${usd(f.unreleased_stock)}. 세 갈래의 합이 유통량 변화와 같습니다(DefiLlama 체인별 집계 기준).`
      + (f.inconsistent ? ` <span class="t-watch">원천의 발행·유입 칸과 유통량이 맞지 않아(유출분이 음수) 분해 값을 그대로 믿기 어렵습니다.</span>` : "") + `</p>`;
    el.hidden = false;
  }
  async function loadChainHistory() {
    try {
      const r = await fetch("data/history_chain.json", { cache: "no-cache" });
      if (!r.ok) throw new Error("history_chain " + r.status);
      initChains(await r.json());
    } catch (e) {
      const sel = $("#chain-pick");
      if (sel) { sel.disabled = true; sel.title = "체인별 시계열을 아직 받지 못했습니다."; }
    }
  }

  function initTrend(hist) {
    TREND.opts = trendOptions(hist);
    const sel = $("#series-pick"), hint = $("#series-hint");
    sel.innerHTML = TREND.opts
      .map((o) => `<option value="${esc(o.key)}">${esc(o.label)}</option>`).join("");
    if (TREND.opts.length <= 1) {
      sel.disabled = true;
      hint.textContent = "종목별 시계열이 아직 없습니다 — python etl/fetch.py 를 다시 실행하면 채워집니다.";
    } else {
      hint.textContent = `종목별 ${TREND.opts.length - 1}종`;
    }
    sel.addEventListener("change", () => { TREND.key = sel.value; syncChainOptions(); renderTrend(); });
    $("#chain-pick").addEventListener("change", (e) => { TREND.chain = e.target.value; renderTrend(); });
    $("#csv-dl").addEventListener("click", downloadTrendCsv);
    $("#png-dl").addEventListener("click", downloadTrendPng);

    // 표시 기간 (1M·3M·6M·1Y·전체)
    document.querySelectorAll("#trend-range .range-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        TREND.days = Number(btn.dataset.days) || 0;
        renderTrend();
      });
    });

    // 세그먼트 토글 — 발행잔액 ↔ 30일 순증감률
    document.querySelectorAll("#trend-seg .seg-btn").forEach((b) => {
      b.addEventListener("click", () => {
        const m = b.dataset.metric;
        if (m === TREND.metric) return;
        TREND.metric = m;
        renderTrend();
      });
    });
    renderTrend();

    // 화면 폭이 바뀌어 차트 높이 구간이 달라질 때만 다시 그린다.
    let timer = 0, lastH = chartHeight();
    addEventListener("resize", () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const h = chartHeight();
        if (h !== lastH) { lastH = h; renderTrend(); }
      }, 180);
    });
  }

  // ── 막대 ────────────────────────────────────────────────
  function bars(el, items, max) {
    const m = max || Math.max(...items.map((i) => i.share), 1);
    el.innerHTML = items.map((i) => `<div class="bar-r${i.algo ? " algo" : ""}${i.pinned ? " pinned" : ""}">
      <span class="bar-l">${esc(i.label)}${i.pinned ? '<span class="bar-tag">감시</span>' : ""}</span>
      <span class="bar-n">${shareTxt(i.share, i.amount)}<span style="color:var(--dim)"> · $${usdC(i.amount)}</span></span>
      <span class="bar-t"><span class="bar-f" style="width:${(i.share / m * 100).toFixed(1)}%"></span></span>
    </div>`).join("");
  }

  // ── 표 ──────────────────────────────────────────────────
  let TABLE_ROWS = []; // 개요 패널이 참조할 행 데이터 (GAUGE_ROWS 와 같은 역할)

  // 정렬. 머리글을 누르면 그 열로 정렬하고, 다시 누르면 방향을 뒤집는다.
  // 값이 없는 칸(—)은 방향과 관계없이 항상 맨 아래로 보낸다.
  const SORT_COLS = [
    { key: "symbol", type: "text" },
    { key: "kr", type: "kr", hint: "국내 거래지원 거래소 수 순" },
    { key: "mechanism_ko", type: "text" },
    { key: "peg_currency", type: "text" },
    { key: "mcap_usd", type: "num" },
    { key: "share", type: "num" },
    { key: "dev_bp", type: "abs", hint: "편차 크기(절댓값) 순" },
    { key: "chg_7d", type: "num" },
    { key: "chg_30d", type: "num" },
    { key: "grade", type: "grade" },
  ];
  const GRADE_RANK = { breach: 3, watch: 2, sound: 1, unknown: 0 };
  const SORT = { col: 4, dir: "descending", src: [] };

  const sortVal = (a, c) => {
    const v = a[c.key];
    if (c.type === "grade") return GRADE_RANK[v] ?? -1;
    if (c.type === "kr") return krCount(krKey(a));
    if (c.type === "abs") return v == null ? null : Math.abs(v);
    if (c.type === "num") return v == null || !isFinite(v) ? null : v;
    return v == null ? null : String(v);
  };

  function sortedRows() {
    const c = SORT_COLS[SORT.col];
    const sign = SORT.dir === "ascending" ? 1 : -1;
    return SORT.src
      .map((a, i) => ({ a, i }))
      .sort((x, y) => {
        const vx = sortVal(x.a, c), vy = sortVal(y.a, c);
        if (vx == null && vy == null) return x.i - y.i;
        if (vx == null) return 1;
        if (vy == null) return -1;
        const d = c.type === "text" ? vx.localeCompare(vy, "ko") : vx - vy;
        return d ? d * sign : x.i - y.i;
      })
      .map((r) => r.a);
  }

  function initTableSort() {
    const ths = Array.from(document.querySelectorAll("#tbl thead th"));
    ths.forEach((th, i) => {
      const c = SORT_COLS[i];
      if (!c || th.querySelector(".th-sort")) return;
      const label = th.textContent.trim();
      th.innerHTML = `<button type="button" class="th-sort" title="${esc(c.hint || label + " 기준 정렬")}">${esc(label)}</button>`;
      th.querySelector("button").addEventListener("click", () => {
        if (SORT.col === i) SORT.dir = SORT.dir === "descending" ? "ascending" : "descending";
        else { SORT.col = i; SORT.dir = c.type === "text" ? "ascending" : "descending"; }
        paintTable();
      });
    });
  }

  function paintSortState() {
    document.querySelectorAll("#tbl thead th").forEach((th, i) => {
      if (i === SORT.col) th.setAttribute("aria-sort", SORT.dir);
      else th.removeAttribute("aria-sort");
    });
  }

  function renderTable(d) {
    SORT.src = d.assets || [];
    initTableTools();
    // 표에는 하한 이상 종목 중 발행잔액 상위 60종만 실려 온다. 문장의 건수도
    // 표 안에서 세어야 아래 '경보·주의' 거르기 결과와 맞는다.
    const nB = SORT.src.filter((a) => a.grade === "breach").length;
    const nW = SORT.src.filter((a) => a.grade === "watch").length;
    setLead("table",
      `발행잔액 상위 ${bold(SORT.src.length + "종")} 가운데 경보 ${bold(String(nB))} · 주의 ${bold(String(nW))}종입니다.`);
    initTableSort();
    paintTable();
  }

  // 검색·거르기·더 보기 (DefiLlama·rwa.xyz 의 표 도구줄 방식)
  const TBL = { q: "", f: "all", limit: 25, all: false };
  const PAGE = 25;
  const matchRow = (a) => {
    if (TBL.f === "alert" && !(a.grade === "watch" || a.grade === "breach")) return false;
    if (TBL.f === "kr" && !(krCount(krKey(a)) > 0)) return false;
    if (TBL.f !== "all" && TBL.f !== "alert" && TBL.f !== "kr" && a.mechanism !== TBL.f) return false;
    if (TBL.q) {
      const q = TBL.q.toLowerCase();
      return String(a.symbol || "").toLowerCase().includes(q) || String(a.name || "").toLowerCase().includes(q)
        || String(a.issuer || "").toLowerCase().includes(q);
    }
    return true;
  };

  function initTableTools() {
    const q = $("#tbl-q");
    if (!q || q._bound) return;
    q._bound = true;
    let t = 0;
    q.addEventListener("input", () => {
      clearTimeout(t);
      t = setTimeout(() => { TBL.q = q.value.trim(); TBL.all = false; paintTable(); }, 120);
    });
    // data-f 가 있는 칩만 표 거르기다. 같은 .tbl-tools 모양을 쓰는 다른 탭의 칩(사건 포함, 보고용 복사)은
    // 표를 건드리지 않아야 한다.
    document.querySelectorAll(".tbl-tools .chip[data-f]").forEach((c) => {
      c.addEventListener("click", () => {
        TBL.f = c.dataset.f; TBL.all = false;
        document.querySelectorAll(".tbl-tools .chip[data-f]").forEach((x) =>
          x.setAttribute("aria-pressed", String(x === c)));
        paintTable();
      });
    });
    $("#tbl-more").addEventListener("click", () => { TBL.all = !TBL.all; paintTable(); });
  }

  // 좁은 화면 요약 — 표를 옆으로 밀지 않아도 등급·발행잔액·30일 증감이 종목 칸 안에 보이게 한다.
  // 넓은 화면에서는 CSS 로 숨긴다(같은 값이 오른쪽 열에 있으므로 화면 낭독기에도 숨김).
  function mobSummary(a) {
    const g = GRADE_KO[a.grade] || "";
    return `<span class="tmob" aria-hidden="true"><span class="pill is-${a.grade} t-${a.grade}">${g}</span>`
      + `<span>$${usd(a.mcap_usd)}</span><span class="t-${a.grade_redemption}">30일 ${chgTxt(a.chg_30d)}</span></span>`;
  }

  // 주요 신호의 "보기"에서 부른다. 거르기·검색·"더 보기"에 가려진 종목이면 풀고 그 행으로 내려가 잠깐 표시한다.
  function jumpToRow(id) {
    if (!SORT.src.some((a) => String(a.id) === id)) return false;
    let idx = sortedRows().filter(matchRow).findIndex((a) => String(a.id) === id);
    if (idx < 0) {
      TBL.q = ""; TBL.f = "all";
      const q = $("#tbl-q"); if (q) q.value = "";
      document.querySelectorAll(".tbl-tools .chip[data-f]").forEach((x) =>
        x.setAttribute("aria-pressed", String(x.dataset.f === "all")));
      idx = sortedRows().filter(matchRow).findIndex((a) => String(a.id) === id);
    }
    if (idx >= PAGE) TBL.all = true;
    paintTable();
    const tr = document.querySelector(`#tbl tbody tr[data-id="${typeof CSS !== "undefined" && CSS.escape ? CSS.escape(id) : id}"]`);
    if (!tr) return false;
    requestAnimationFrame(() => {
      tr.scrollIntoView({ block: "center" });
      tr.classList.remove("row-flash");
      void tr.offsetWidth; // 같은 행을 다시 눌러도 표시가 다시 돌게
      tr.classList.add("row-flash");
      setTimeout(() => tr.classList.remove("row-flash"), 2600);
    });
    return true;
  }

  function paintTable() {
    popClose(); // 다시 그리면 열려 있던 개요의 기준 행이 사라진다
    paintSortState();
    const matched = sortedRows().filter(matchRow);
    const rows = TBL.all ? matched : matched.slice(0, PAGE);
    const total = SORT.src.length;
    $("#tbl-count").textContent = matched.length === total
      ? `${total}종` : `${matched.length}종 / 전체 ${total}종`;
    const more = $("#tbl-more-wrap");
    if (more) {
      more.hidden = matched.length <= PAGE;
      $("#tbl-more").textContent = TBL.all ? "처음 25종만 보기" : `나머지 ${matched.length - PAGE}종 더 보기`;
    }
    TABLE_ROWS = rows;
    const icons = hasIcons(rows);
    if (!rows.length) {
      $("#tbl tbody").innerHTML = `<tr class="empty-row"><td colspan="10">조건에 맞는 종목이 없습니다.</td></tr>`;
      return;
    }
    $("#tbl tbody").innerHTML = rows.map((a, i) => `<tr data-id="${esc(String(a.id))}">
      <td><span class="tsym-cell">${icons ? iconCell(a) : ""}<button type="button" class="tsym sym-btn"
          data-i="${i}" aria-expanded="false"
          aria-label="${esc(a.symbol)} 발행사 개요 열기">${esc(a.symbol)}</button><span class="tname" title="${esc(a.name || "")}">${esc(a.name || "")}</span></span>${mobSummary(a)}</td>
      <td class="td-ex">${krLogos(krKey(a))}</td>
      <td>${a.mechanism_ko}</td>
      <td>${a.peg_currency}</td>
      <td class="num">$${usd(a.mcap_usd)}${wonSub(a.mcap_usd)}</td>
      <td class="num">${a.share.toFixed(2)}%</td>
      <td class="num t-${a.grade_peg}"${a.dev_bp == null && isYieldBearing(a)
        ? ' title="이자부 토큰화 상품 — $1 고정이 목표가 아니라 편차를 계산하지 않습니다"' : ""
      }>${a.dev_bp == null ? "—" : signed(a.dev_bp, 1)}</td>
      <td class="num">${chgTxt(a.chg_7d)}</td>
      <td class="num t-${a.grade_redemption}">${chgTxt(a.chg_30d)}</td>
      <td><span class="pill is-${a.grade} t-${a.grade}" tabindex="0" data-tip="${esc(gradeWhy(a))}">${GRADE_KO[a.grade]}</span></td>
    </tr>`).join("");
  }

  // 등급 말풍선 — 왜 이 등급인지 한두 줄로. 기준값은 스냅숏의 임계값을 그대로 쓴다.
  let GRADE_THR = {};
  // ISO 시각 → 한국 날짜(YY.MM.DD)
  const fmtDay = (iso) => {
    const d = new Date(iso);
    return isNaN(d) ? "—" : d.toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul", year: "2-digit", month: "2-digit", day: "2-digit" });
  };
  function gradeWhy(a) {
    const t = GRADE_THR;
    const bp = (v) => (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(1) + "bp";
    const pc = (v) => (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(1) + "%";
    const peg = a.dev_bp != null
      ? `페그 편차 ${bp(a.dev_bp)} — 주의 ±${t.peg_watch_bp}bp · 경보 ±${t.peg_breach_bp}bp`
      : isYieldBearing(a) ? "페그 편차: 이자가 쌓여 가격이 오르는 상품이라 계산하지 않음"
      : a.peg_currency && a.peg_currency !== "USD" ? `페그 편차: ${a.peg_currency} 연동이라 달러 기준 편차를 재지 않음`
      : a.price_stale_h != null ? "페그 편차: 최근 48시간 안의 시장 가격이 없어 잴 수 없음"
      : "페그 편차: 시장 가격이 없어 잴 수 없음";
    const st = a.supply_stale;
    const sb = a.source_break;
    const sbOff = sb && (sb.excluded || []).includes("chg_30d");
    const red = sbOff
      ? `30일 발행량: 원천(DefiLlama) ${sb.kind === "confirmed" ? "집계 방식 변경(출처 확인)" : "집계 단절 의심(체인 몫 급감)"} — ${fmtDay(sb.since)} 앞뒤 값을 비교하면 실제 상환이 아닌데도 크게 준 것처럼 보여 증감률·상환 등급에서 뺌`
        + (sb.chg_30d_raw != null ? `(원래 계산값 ${pc(sb.chg_30d_raw)})` : "")
      : st
      ? `30일 발행량: 원천(DefiLlama) 갱신 정지 의심 — 이 사이트가 ${fmtDay(st.since)}부터 관측한 발행량이 그대로인데 원천은 하루 새 ${st.chg_1d_raw > 0 ? "+" : "−"}${Math.abs(st.chg_1d_raw).toLocaleString("en-US", { maximumFractionDigits: 1 })}%로 표시해 증감률을 쓰지 않음`
      : a.chg_30d != null
      ? `30일 발행량 ${pc(a.chg_30d)} — 주의 ${t.redemption_watch}% · 경보 ${t.redemption_breach}% 이하`
      : "30일 발행량: 30일 전 수량이 없어 잴 수 없음";
    const why = [];
    if (a.grade_peg === "breach" || a.grade_peg === "watch")
      why.push(`페그 편차가 ${a.grade_peg === "breach" ? "경보" : "주의"}선을 넘음`);
    if (a.grade_redemption === "breach" || a.grade_redemption === "watch")
      why.push(`30일 순감(상환)이 ${a.grade_redemption === "breach" ? "경보" : "주의"}선을 넘음`);
    if (a.price_quality === "degraded")
      why.push(`가격 출처끼리 ${a.price_spread_bp != null ? a.price_spread_bp + "bp" : ""} 어긋나 관측 신뢰도가 낮음(주의로 표시)`);
    const head = sbOff && a.grade !== "breach" && a.grade !== "watch"
      ? `${a.grade === "sound" ? "정상(페그 기준)" : "미측정"} — 원천 집계가 ${fmtDay(sb.since)}에 끊겨 30일 발행량 기준은 판단하지 않음`
      : a.grade === "unknown" ? (st || a.price_stale_h != null ? "미측정 — 원천 값(발행량·가격)이 멈춰 있어 판단할 수 없음"
        : "미측정 — 가격과 30일 전 수량이 모두 없어 판단할 수 없음")
      : a.grade === "sound" ? "정상 — 두 기준 모두 주의선 안쪽"
      : `${GRADE_KO[a.grade]} — ${why.join(", ") || "기준 초과"}`;
    const lines = [head, "· " + peg, "· " + red];
    // 페그 편차가 몇 개의 가격으로 확인된 값인지 — 1곳뿐이면 호가가 얇거나 멈춘 가격일 수 있다.
    if (a.dev_bp != null && a.price_sources != null) {
      if (a.price_sources >= 2)
        lines.push(`· 가격 출처 ${a.price_sources}곳(DefiLlama·CoinGecko) 중간값 기준`
          + (a.price_spread_bp != null ? `, 두 가격 차이 ${a.price_spread_bp}bp` : ""));
      else if (a.price_sources === 1)
        lines.push(a.price == null
          ? "· 가격 출처 1곳(CoinGecko)뿐 — DefiLlama 가격이 없어 CoinGecko 가격으로 잰 값"
          : "· 가격 출처 1곳(DefiLlama)뿐 — 두 번째 가격으로 확인하지 못한 값");
    }
    if (a.price_stale_h != null)
      lines.push(a.price == null && a.circulating
        ? `· CoinGecko 가격($${(a.mcap_usd / a.circulating).toPrecision(4)})은 ${Math.round(a.price_stale_h).toLocaleString("en-US")}시간 전 마지막 시세라 페그 편차에 쓰지 않음(거래가 끊겼을 수 있음 — 발행잔액 금액만 이 값으로 계상)`
        : `· CoinGecko 가격은 ${Math.round(a.price_stale_h).toLocaleString("en-US")}시간 전 마지막 시세라 교차 확인에 쓰지 않음`);
    if (a.grade === "breach" && t.systemic_share_pct != null) {
      const sysA = a.systemic != null ? a.systemic : a.share >= t.systemic_share_pct;
      if (!sysA)
        lines.push(`· 시장 비중 ${a.share.toFixed(2)}%로 ${t.systemic_share_pct}% 미만 — 시스템 등급에는 ‘주의’로만 반영`);
      else if (a.share < t.systemic_share_pct && a.systemic_basis_share != null)
        lines.push(`· 지금 비중 ${a.share.toFixed(2)}%지만 30일 전 규모 기준 ${a.systemic_basis_share.toFixed(2)}%로 시장 영향 종목 — 시스템 ‘경보’에 반영`);
    }
    return lines.join("\n");
  }

  function renderThresholds(t, wm) {
    const items = [
      ["페그 편차", `주의 ±${t.peg_watch_bp}bp · 경보 ±${t.peg_breach_bp}bp`],
      ...(wm ? [["감시목록 페그 편차(엔·원 기준)",
        `주의 ±${wm.peg_watch_bp}bp · 경보 ±${wm.peg_breach_bp}bp (환율 시차 허용 ${wm.fx_lag_tolerance_bp}bp 포함) · 유통액 $${usdR(wm.min_reliable_mcap_usd)} 미만은 등급 미부여`]] : []),
      ["30일 순증감률", `주의 ${t.redemption_watch}% · 경보 ${t.redemption_breach}%`],
      ["발행사 집중도", `HHI ${t.hhi_concentrated.toLocaleString()} 초과 시 고집중`],
      ["알고리즘형 비중", `${t.algo_share_watch}% 초과 시 주의`],
      ["관측 하한", `발행잔액 $${usdR(t.min_mcap_usd)} 이상`],
      ...(t.systemic_share_pct != null ? [["시장 영향 종목",
        `전체 발행잔액의 ${t.systemic_share_pct}% 이상(액면가 기준, 지금과 30일 전 발행량 중 큰 값) — 시스템 ‘경보’와 합성점수 페그·상환 요소는 이 종목들로만 판단(작은 종목 경보는 시스템 ‘주의’)`]] : []),
    ];
    $("#thr-list").innerHTML = items
      .map(([k, v]) => `<li><span class="thr-k">${k}</span> — <span class="thr-v">${v}</span></li>`).join("");
  }

  // ── 동결 조치 ───────────────────────────────────────────
  const KIND_KO = { freeze: "동결", unfreeze: "해제", seize: "소각" };

  function renderFreeze(f) {
    const sec = $("#freeze-sec");
    if (!f || !f.issuers || !f.issuers.length) return;
    sec.hidden = false;
    $("#freeze-empty").hidden = true;

    const t = f.totals, days = f.meta.lookback_days;
    $("#fz-freeze").textContent = t.freeze.toLocaleString();
    const chains = f.meta.chains || ["Ethereum"];
    const CH_KO = { Ethereum: "이더리움", Tron: "트론", Solana: "솔라나", Arbitrum: "아비트럼", Polygon: "폴리곤",
      Base: "베이스", Optimism: "옵티미즘", Avalanche: "아발란체" };
    const chKo = (c) => CH_KO[c] || c;
    $("#fz-window").textContent = `최근 ${days}일 · ${chains.length === 1 ? chKo(chains[0]) : chains.length + "개 체인"}`;
    $("#fz-unfreeze").textContent = t.unfreeze.toLocaleString();
    $("#fz-seize").textContent = t.seize.toLocaleString();
    $("#fz-seize").className = "fig-v" + (t.seize ? " t-breach" : "");
    $("#fz-amount").textContent = t.seized_units ? usd(t.seized_units) : "—";
    {
      const topSeize = (f.issuers || []).slice().sort((x, y) => (y.seize || 0) - (x.seize || 0))[0];
      setLead("freeze",
        `최근 ${days}일(${esc(chains.length === 1 ? chKo(chains[0]) : chains.map(chKo).join("·"))}) 동결 ${bold(t.freeze.toLocaleString() + "건")}, 잔액 소각 ${bold(t.seize.toLocaleString() + "건")}이 있었습니다.`
        + (topSeize && topSeize.seize && t.seize
          ? ` 소각의 ${Math.round(topSeize.seize / t.seize * 100)}%는 ${esc(topSeize.issuer)}가 했습니다.` : "")
        + (f.frozen_balance && f.frozen_balance.checked
          ? ` 아직 동결된 주소의 현재 잔액은 ${bold("$" + usd(f.frozen_balance.total_units))}입니다${f.frozen_balance.coverage_pct < 99 ? `(${f.frozen_balance.coverage_pct}% 확인)` : ""}.` : ""));
    }

    // 아직 묶여 있는 금액 — 동결 주소의 현재 잔액(동결 이벤트에는 금액이 없어 직접 읽은 값)
    const fbz = f.frozen_balance;
    const bwrap = $("#fz-bal-wrap");
    if (bwrap) {
      const ok = !!(fbz && fbz.addresses);
      bwrap.hidden = !ok;
      if (ok) {
        const rd = fbz.recent_days || 7;
        const cov = fbz.coverage_pct != null ? fbz.coverage_pct : 0;
        $("#fz-bal-recent-h").textContent = `최근 ${rd}일 동결분`;
        $("#fz-bal-lead").innerHTML =
          `조회 기간에 동결된 뒤 아직 풀리거나 소각되지 않은 주소 ${bold(fbz.addresses.toLocaleString() + "곳")} 가운데 `
          + `${fbz.checked.toLocaleString()}곳의 잔액을 읽었고, 합계는 ${bold("$" + usd(fbz.total_units))}입니다.`
          + (fbz.recent_units ? ` 최근 ${rd}일 동안 동결된 주소에 그중 $${usd(fbz.recent_units)}가 있습니다.` : "")
          + (cov < 99 ? ` <span class="t-watch">아직 ${(fbz.addresses - fbz.checked).toLocaleString()}곳은 읽지 못해 합계에서 빠졌습니다(회차마다 이어 읽음).</span>` : "");
        $("#fz-bal tbody").innerHTML = (fbz.symbols || []).map((r) => `<tr>
          <td>${esc(r.issuer)} <span class="tname">${esc(r.symbol)}</span></td>
          <td class="num fz-bal-v">${r.checked ? "$" + usd(r.units) : "—"}</td>
          <td class="num">${r.recent_addresses ? "$" + usd(r.recent_units) + ` <span class="sig-dim">${r.recent_addresses.toLocaleString()}곳</span>` : `<span class="sig-dim">—</span>`}</td>
          <td class="num">${r.addresses.toLocaleString()}</td>
          <td class="num">${r.checked.toLocaleString()}${r.checked < r.addresses ? ` <span class="sig-dim">(${Math.round(r.checked / r.addresses * 100)}%)</span>` : ""}</td>
        </tr>`).join("");
        const shortA = (a) => (a && a.length > 12 ? a.slice(0, 8) + "…" + a.slice(-4) : a || "—");
        const top = (fbz.top || []).slice(0, 5);
        $("#fz-bal-top tbody").innerHTML = !top.length
          ? `<tr class="empty-row"><td colspan="5">잔액이 남은 동결 주소가 아직 없습니다.</td></tr>`
          : top.map((x) => `<tr>
          <td>${new Date(x.frozen_at * 1000).toLocaleDateString("ko-KR", { year: "2-digit", month: "2-digit", day: "2-digit" })}</td>
          <td>${esc(x.issuer)} <span class="tname">${esc(x.symbol)}</span></td>
          <td class="num fz-bal-v">$${usd(x.units)}</td>
          <td>${esc(chKo(x.chain))}</td>
          <td class="fz-addr" title="${esc(x.addr)}">${esc(shortA(x.addr))}</td>
        </tr>`).join("");
      }
    }

    if (f.meta.notes && f.meta.notes.length) {
      $("#fz-notes").textContent = "확인 필요 — " + f.meta.notes.join(" / ");
    }

    // 시간축
    const now = Math.floor(Date.now() / 1000), from = now - days * 86400;
    const at = (ts) => clamp((ts - from) / (now - from), 0, 1) * 100;
    // 3개월 이하면 월·일, 그보다 길면 연·월. 눈금은 매월 1일(짧은 기간) 또는 양끝·가운데.
    const brief = days <= 120;
    const label = (ts) => new Date(ts * 1000).toLocaleDateString("ko-KR",
      brief ? { month: "short", day: "numeric" } : { year: "2-digit", month: "short" });
    let marks = [from, (from + now) / 2, now];
    if (brief) {
      marks = [];
      const d0 = new Date(from * 1000);
      for (let d = new Date(Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth() + 1, 1)); d.getTime() / 1000 < now; d.setUTCMonth(d.getUTCMonth() + 1)) {
        marks.push(d.getTime() / 1000);
      }
    }
    $("#fz-axis").innerHTML = marks.map((ts, i) =>
      `<span style="left:${at(ts).toFixed(2)}%"${brief ? ' class="mid"' : ""}>${label(ts)}</span>`).join("");

    // 발행사 레인
    const byIssuer = {};
    (f.events || []).forEach((e) => {
      if (e.kind === "unfreeze") return;
      (byIssuer[e.issuer] = byIssuer[e.issuer] || []).push(e);
    });
    const spikeKey = new Set((f.spikes || []).map((x) => x.symbol + "|" + x.date));
    $("#fz-lanes").innerHTML = f.issuers.map((r) => {
      // 일별 집계(daily)가 있으면 그것으로 — events 는 최근 500건만 실려 와 오래된 표식이 빠진다.
      const dd = (f.daily || {})[r.symbol];
      const ticks = dd
        ? Object.entries(dd).map(([d, [fz, sz]]) => {
            const ts = Date.parse(d + "T12:00:00Z") / 1000;
            const sp = spikeKey.has(r.symbol + "|" + d);
            return `<i class="fz-tick${sz ? " seize" : ""}${sp ? " spike" : ""}" style="left:${at(ts).toFixed(2)}%" title="${d} 동결 ${fz} · 소각 ${sz}${sp ? " · 집중 조치일" : ""}"></i>`;
          }).join("")
        : (byIssuer[r.issuer] || []).map((e) =>
            `<i class="fz-tick${e.kind === "seize" ? " seize" : ""}" style="left:${at(e.t).toFixed(2)}%"></i>`
          ).join("");
      const n = r.freeze + r.seize;
      const chs = Object.entries(r.chains || {}).filter(([, v]) => v).sort((a, b) => b[1] - a[1])
        .map(([c, v]) => `${chKo(c)} ${v.toLocaleString()}`).join(" · ");
      return `<li class="grow" title="${esc(chs)}">
        <span class="gsym">${r.symbol}</span>
        <span class="fz-lane" role="img" aria-label="${r.issuer} ${r.symbol} 조치 ${n}건">${ticks}</span>
        <span class="gval">${n.toLocaleString()}</span>
      </li>`;
    }).join("");

    // 체인별 표 — 체인·종목마다 건수와 수집 상태
    const bc = f.by_chain || [];
    const wrap = $("#fz-chains-wrap");
    if (wrap) {
      wrap.hidden = !bc.length;
      $("#fz-chains tbody").innerHTML = bc.map((r) => {
        const state = !r.ok ? `<span class="t-watch">${/무료 키 미지원/.test(r.note || "") ? "제외" : "조회 실패"}</span>`
          : !r.complete ? `<span class="t-watch">과거 기록 채우는 중</span>` : "정상";
        return `<tr>
          <td>${esc(chKo(r.chain))}</td><td>${esc(r.symbol)}</td>
          <td class="num">${(r.freeze || 0).toLocaleString()}</td>
          <td class="num">${(r.unfreeze || 0).toLocaleString()}</td>
          <td class="num">${r.freeze >= 30 ? Math.round((r.unfreeze || 0) / r.freeze * 100) + "%" : `<span class="sig-dim">—</span>`}</td>
          <td class="num">${(r.seize || 0).toLocaleString()}</td>
          <td>${state}${r.note && !/^과거 기록/.test(r.note) ? ` <span class="sig-dim">${esc(r.note.replace(/ — 제외$/, ""))}</span>` : ""}</td>
        </tr>`;
      }).join("");
    }

    // 집중 조치일 — 한 종목이 하루에 평소의 몇 배를 동결·소각한 날
    const spw = $("#fz-spikes-wrap");
    const sps = f.spikes || [];
    if (spw) {
      spw.hidden = !sps.length;
      $("#fz-spikes tbody").innerHTML = sps.map((x) => {
        const chs = Object.entries(x.chains || {}).sort((a, b) => b[1] - a[1])
          .map(([c, v]) => `${esc(chKo(c))} ${v.toLocaleString()}`).join(" · ");
        const vs = x.median > 0 ? `${(x.n / x.median).toFixed(x.n / x.median >= 10 ? 0 : 1)}배` : "평소 0건";
        const what = `동결 ${x.freeze.toLocaleString()}` + (x.seize ? ` · <span class="kind-seize">소각 ${x.seize.toLocaleString()}</span>` : "");
        return `<tr>
          <td>${esc(x.date)}</td>
          <td>${esc(x.issuer)} <span class="tname">${esc(x.symbol)}</span></td>
          <td class="num" title="${what.replace(/<[^>]+>/g, "")}">${x.n.toLocaleString()}</td>
          <td class="num">${vs}</td>
          <td class="num"${x.frozen_open ? ` title="그날 동결돼 아직 묶인 주소 ${x.frozen_open}곳 중 ${x.frozen_checked || 0}곳의 현재 잔액 합"` : ""}>${x.frozen_checked ? "$" + usd(x.frozen_units) : `<span class="sig-dim">—</span>`}</td>
          <td>${chs}</td>
          <td>${(x.joint || []).length ? `<span class="t-watch">${x.joint.map(esc).join("·")}</span>` : `<span class="sig-dim">—</span>`}</td>
        </tr>`;
      }).join("");
      const rule = f.spike_rule || { min: 20, mult: 5 };
      $("#fz-spike-rule").textContent =
        `기준: 그 종목의 하루 건수가 조회 기간 일별 중앙값(조치 없는 날 0 포함)의 ${rule.mult}배 이상이면서 ${rule.min}건 이상인 날. 건수 큰 순 최대 ${sps.length >= 12 ? 12 : sps.length}일. 해제는 세지 않습니다. 레인의 굵은 표식이 이 날들입니다. ‘같은 날’은 그날 다른 종목도 집중 조치일이었다는 뜻입니다.`;
    }

    // 최근 조치
    const short = (a) => (a && a.length > 12 ? a.slice(0, 8) + "…" + a.slice(-4) : a || "—");
    $("#fz-tbl tbody").innerHTML = !(f.events || []).length
      ? `<tr class="empty-row"><td colspan="6">최근 ${days}일 동안 관측된 조치가 없습니다.</td></tr>`
      : (f.events || []).slice(0, 60).map((e) => `<tr>
      <td>${new Date(e.t * 1000).toLocaleDateString("ko-KR", { year: "2-digit", month: "2-digit", day: "2-digit" })}</td>
      <td>${e.issuer} <span class="tname">${e.symbol}</span></td>
      <td>${esc(chKo(e.chain || "Ethereum"))}</td>
      <td class="kind-${e.kind}">${KIND_KO[e.kind]}</td>
      <td class="fz-addr">${short(e.addr)}</td>
      <td class="num">${e.units ? usd(e.units) : e.bal != null ? `<span title="동결 주소의 현재 잔액">$${usd(e.bal)}</span>` : "—"}</td>
    </tr>`).join("");
  }

  // ── 김치프리미엄 ────────────────────────────────────────
  let PREM_HIST = null; // 실시간 갱신(liveTick)은 이력 없이 부르므로 마지막 이력을 기억해 둔다
  function renderPremium(p, hist) {
    if (!p || !p.assets || !p.assets.length) return;
    const redraw = !!hist; // 실시간 갱신 때는 차트를 다시 그리지 않는다(커서 위치 유지)
    if (hist) PREM_HIST = hist; else hist = PREM_HIST;
    $("#premium-sec").hidden = false;
    $("#premium-empty").hidden = true;

    const thr = p.meta.thresholds || {};
    const sw = thr.stable_watch_pct != null ? thr.stable_watch_pct : 0.5;
    const sb = thr.stable_breach_pct != null ? thr.stable_breach_pct : 1.5;
    const cw = thr.watch_pct != null ? thr.watch_pct : 3.0;
    const cb = thr.breach_pct != null ? thr.breach_pct : 7.0;

    const gradeOf = (prem, stable) => {
      if (prem == null) return "unknown";
      const w = stable ? sw : cw, b = stable ? sb : cb;
      if (prem <= (thr.inverted_pct != null ? thr.inverted_pct : -1)) return "watch";
      if (prem >= b) return "breach";
      if (prem >= w) return "watch";
      return "sound";
    };

    // 스테이블 평균 (신규 필드, 없으면 basket으로 폴백)
    const stableAvg = p.stable_avg_pct != null ? p.stable_avg_pct : null;
    const stableGrade = p.stable_grade || gradeOf(stableAvg, true);
    const pmStable = $("#pm-stable");
    if (pmStable) {
      pmStable.textContent = stableAvg != null ? signed(stableAvg, 2, "%") : "—";
      pmStable.className = "fig-v t-" + (stableAvg != null ? stableGrade : "unknown");
    }
    if (stableAvg != null) {
      const inv = thr.inverted_pct != null ? thr.inverted_pct : -1;
      const line = stableAvg <= inv ? `역프리미엄 주의선(${inv}%)`
        : stableGrade === "breach" ? `경보선(${sb}%)` : stableGrade === "watch" ? `주의선(${sw}%)` : null;
      setLead("premium",
        `국내 거래소의 USDT·USDC가 해외 기준($1)보다 평균 ${bold(signed(stableAvg, 2, "%"))} `
        + (stableAvg >= 0 ? "비싸게" : "싸게") + " 거래됩니다"
        + (line ? (stableAvg <= inv ? ` — ${line} 아래입니다.` : ` — ${line}을 넘었습니다.`) : "."));
      putSignals("premium", line ? [{
        sev: stableGrade, tab: "premium", label: "김치프리미엄",
        html: `스테이블코인 김치프리미엄 ${bold(signed(stableAvg, 2, "%"))} <span class="sig-dim">· ${esc(line)} ${stableAvg <= inv ? "하회" : "초과"}</span>`,
      }] : []);
    }

    const cryptoAvg = p.crypto_avg_pct != null ? p.crypto_avg_pct : p.basket_avg_pct;
    const cryptoGrade = p.crypto_grade || p.basket_grade || gradeOf(cryptoAvg, false);
    $("#pm-avg").textContent = cryptoAvg != null ? signed(cryptoAvg, 2, "%") : "—";
    $("#pm-avg").className = "fig-v t-" + (cryptoAvg != null ? cryptoGrade : "unknown");
    // 환율: 국내 시각(하나은행 고시) 우선, ECB 기준율은 비교용 — 둘이 벌어지면 프리미엄이 그만큼 달라진다.
    const pmFx = $("#pm-fx");
    pmFx.textContent = `USD/KRW ${p.meta.fx_usdkrw.toLocaleString()}`
      + (p.meta.fx_basis === "live" ? (p.meta.fx_live_kind === "naver" ? " (하나은행 고시)" : " (시장 환율)")
        : p.meta.fx_basis === "ecb" ? " (ECB 기준율)" : "")
      // 업비트 시세가 막힌 회차는 빗썸 가격으로 대신 계산한다(etl/fetch_premium.py domestic_ticker).
      + (p.meta.krw_source && !/^Upbit/.test(p.meta.krw_source) ? " · 국내 가격 빗썸(업비트 접속 실패로 대체)" : "");
    const usdtA = (p.assets || []).find((a) => a.asset === "USDT");
    if (p.meta.fx_usdkrw_ecb && p.meta.fx_basis === "live") {
      pmFx.title = `${p.meta.fx_source}\nECB 기준율 ${p.meta.fx_usdkrw_ecb.toLocaleString()}원`
        + (usdtA && usdtA.premium_pct_ecb != null ? ` — 이 환율로 재면 USDT 프리미엄 ${signed(usdtA.premium_pct_ecb, 2, "%")}` : "");
      pmFx.setAttribute("tabindex", "0");
      pmFx.setAttribute("data-tip", pmFx.title);
    } else if (p.meta.fx_source) {
      pmFx.title = p.meta.fx_source;
    }

    const byAsset = {};
    p.assets.forEach((a) => (byAsset[a.asset] = a));

    ["usdt", "usdc"].forEach((k) => {
      const a = byAsset[k.toUpperCase()];
      const el = $("#pm-" + k);
      if (!el) return;
      if (!a || a.premium_pct == null) { el.textContent = "—"; return; }
      el.textContent = signed(a.premium_pct, 2, "%");
      el.className = "fig-v t-" + (a.grade || gradeOf(a.premium_pct, true));
    });

    ["btc", "eth", "xrp"].forEach((k) => {
      const a = byAsset[k.toUpperCase()];
      const el = $("#pm-" + k);
      if (!el) return;
      if (!a || a.premium_pct == null) { el.textContent = "—"; return; }
      el.textContent = signed(a.premium_pct, 2, "%");
      el.className = "fig-v t-" + (a.grade || gradeOf(a.premium_pct, false));
    });

    // 두 차트 모두 커서를 올리면 그날의 USDT·BTC 프리미엄과 둘 사이 스프레드를 함께 보여 준다.
    // 스프레드(BTC − USDT, %p)는 원화로 산 USDT 를 기준으로 잰 BTC 프리미엄에 가깝다
    // (정확히는 (1+BTC)/(1+USDT)−1 이지만 몇 % 범위에서는 차이가 0.1%p 미만).
    const toT = (d) => Math.floor(new Date(d + "T00:00:00Z").getTime() / 1000);
    const btcPts = (hist && (hist.points_btc || hist.points)) || [];
    const usdtPts = (hist && hist.points_usdt) || [];
    const byDay = {};
    btcPts.forEach((d) => { (byDay[d.date] = byDay[d.date] || {}).btc = d.premium_pct; });
    usdtPts.forEach((d) => { (byDay[d.date] = byDay[d.date] || {}).usdt = d.premium_pct; });
    const pct2 = (v) => (v == null ? "—" : signed(v, 2, "%"));
    const tipRows = (first) => (p) => {
      const day = byDay[isoDate(p.t)] || {};
      const spread = day.btc != null && day.usdt != null ? day.btc - day.usdt : null;
      const rows = [["USDT 프리미엄", pct2(day.usdt), first === "usdt" ? "is-main" : ""],
                    ["BTC 프리미엄", pct2(day.btc), first === "btc" ? "is-main" : ""]];
      if (first === "btc") rows.reverse();
      const sp = ["스프레드(BTC−USDT)", spread == null ? "—" : signed(spread, 2, "%p"), first === "spread" ? "is-main" : "is-spread"];
      return first === "spread" ? [sp, ...rows] : [...rows, sp];
    };
    // 기간이 같은 두 시계열의 평균 스프레드 — 핵심 문장 보강용
    const both = Object.values(byDay).filter((d) => d.btc != null && d.usdt != null);
    const lastDay = btcPts.length ? byDay[btcPts[btcPts.length - 1].date] : null;
    // 지금 값은 위 카드와 같은 실시간 수치로 계산한다(없으면 이력의 마지막 날).
    const liveB = byAsset.BTC && byAsset.BTC.premium_pct, liveU = byAsset.USDT && byAsset.USDT.premium_pct;
    const spreadNow = liveB != null && liveU != null ? liveB - liveU
      : lastDay && lastDay.btc != null && lastDay.usdt != null ? lastDay.btc - lastDay.usdt : null;
    const spreadAvg = both.length ? both.reduce((a, d) => a + (d.btc - d.usdt), 0) / both.length : null;
    const spEl = $("#pm-spread");
    if (spEl) {
      spEl.textContent = spreadNow == null ? "—" : signed(spreadNow, 2, "%p");
      $("#pm-spread-s").textContent = spreadAvg == null ? "BTC − USDT" : `BTC − USDT · ${both.length}일 평균 ${signed(spreadAvg, 2, "%p")}`;
    }

    PREM_VIEW.byDay = byDay; PREM_VIEW.btcPts = btcPts; PREM_VIEW.usdtPts = usdtPts; PREM_VIEW.tipRows = tipRows;
    if (redraw) { bindPremTools(); drawPremCharts(); }
  }

  // 김치프리미엄 카드 — 발행 현황 '발행잔액·순증감률' 카드와 같은 구성:
  // 지표 토글(USDT·BTC·스프레드) · 기간(1M·3M·6M, 이력이 180일) · CSV · PNG · 커서 툴팁.
  const PREM_VIEW = { days: 180, metric: "usdt", byDay: {}, btcPts: [], usdtPts: [], tipRows: null, bound: false };
  const PREM_METRIC = {
    usdt: { label: "USDT 프리미엄", host: "#chart-premium-usdt", fig: "#pm-fig-usdt", color: "var(--accent)", unit: "%", d: 2 },
    btc: { label: "BTC 프리미엄", host: "#chart-premium", fig: "#pm-fig-btc", color: "var(--petrol)", unit: "%", d: 2 },
    spread: { label: "프리미엄 스프레드 (BTC − USDT)", host: "#chart-premium-spread", fig: "#pm-fig-spread", color: "var(--watch)", unit: "%p", d: 2 },
  };
  function premSeries(metric) {
    const v = PREM_VIEW;
    if (metric === "usdt") return v.usdtPts.map((d) => ({ date: d.date, v: d.premium_pct }));
    if (metric === "btc") return v.btcPts.map((d) => ({ date: d.date, v: d.premium_pct }));
    return Object.keys(v.byDay).sort()
      .filter((d) => v.byDay[d].btc != null && v.byDay[d].usdt != null)
      .map((d) => ({ date: d, v: Math.round((v.byDay[d].btc - v.byDay[d].usdt) * 1000) / 1000 }));
  }
  function drawPremCharts() {
    const v = PREM_VIEW;
    const toT = (d) => Math.floor(new Date(d + "T00:00:00Z").getTime() / 1000);
    const cut = (arr) => {
      if (!v.days || !arr.length) return arr;
      const last = toT(arr[arr.length - 1].date);
      return arr.filter((d) => toT(d.date) > last - v.days * 86400);
    };
    document.querySelectorAll("#pm-range .range-btn").forEach((btn) =>
      btn.setAttribute("aria-pressed", String((Number(btn.dataset.days) || 0) === v.days)));
    document.querySelectorAll("#pm-seg .seg-btn").forEach((btn) =>
      btn.setAttribute("aria-pressed", String(btn.dataset.metric === v.metric)));
    Object.entries(PREM_METRIC).forEach(([k, m]) => { const f = $(m.fig); if (f) f.hidden = k !== v.metric; });

    // 상단 값: 고른 지표의 최근 관측값(일별 종가 기준)
    const m = PREM_METRIC[v.metric];
    const full = premSeries(v.metric);
    const last = full[full.length - 1];
    $("#pm-tk-label").textContent = m.label;
    $("#pm-tk-value").textContent = last ? signed(last.v, m.d, m.unit) : "—";
    const shown = cut(full);
    const avg = shown.length ? shown.reduce((a, p) => a + p.v, 0) / shown.length : null;
    $("#pm-tk-sub").textContent = last
      ? `최근 관측 ${last.date} · ${shown.length}일 평균 ${signed(avg, m.d, m.unit)} · 일별 종가 기준` : "시계열 없음";

    const height = chartHeight();
    const box = { height, hMin: 200, hMax: Math.round(height * 1.5) };
    Object.entries(PREM_METRIC).forEach(([k, mm]) => {
      const host = $(mm.host);
      const pts = cut(premSeries(k)).map((p) => ({ t: toT(p.date), v: p.v }));
      if (!host || pts.length < 2) return;
      lineChart(host, pts, {
        ...box, color: mm.color, label: mm.label + " 추이", zero: true, interactive: true, fillGradient: true,
        fmt: (x) => x.toFixed(mm.d) + (mm.unit === "%p" ? "%p" : "%"),
        tipRows: v.tipRows(k),
      });
    });
  }
  function downloadPremCsv() {
    const days = Object.keys(PREM_VIEW.byDay).sort();
    if (!days.length) return;
    const n = (x) => (x == null ? "" : x);
    const lines = ["날짜,USDT 프리미엄(%),BTC 프리미엄(%),스프레드 BTC-USDT(%p)"];
    days.forEach((d) => {
      const r = PREM_VIEW.byDay[d];
      const sp = r.btc != null && r.usdt != null ? Math.round((r.btc - r.usdt) * 1000) / 1000 : null;
      lines.push(`${d},${n(r.usdt)},${n(r.btc)},${n(sp)}`);
    });
    // BOM 을 붙여야 엑셀에서 한글 머리글이 깨지지 않는다.
    saveBlob(new Blob(["\ufeff" + lines.join("\r\n") + "\r\n"], { type: "text/csv;charset=utf-8" }),
      `stablecoin-monitor_kimchi-premium_${isoDate(Math.floor(Date.now() / 1000))}.csv`);
  }
  function bindPremTools() {
    if (PREM_VIEW.bound) return;
    PREM_VIEW.bound = true;
    document.querySelectorAll("#pm-range .range-btn").forEach((btn) => {
      btn.addEventListener("click", () => { PREM_VIEW.days = Number(btn.dataset.days) || 0; drawPremCharts(); });
    });
    document.querySelectorAll("#pm-seg .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.dataset.metric === PREM_VIEW.metric) return;
        PREM_VIEW.metric = btn.dataset.metric; drawPremCharts();
      });
    });
    const dl = $("#pm-csv-dl");
    if (dl) dl.addEventListener("click", downloadPremCsv);
    const png = $("#pm-png-dl");
    if (png) png.addEventListener("click", () => exportChartPng($(PREM_METRIC[PREM_VIEW.metric].host),
      `stablecoin-monitor_kimchi-premium_${PREM_VIEW.metric}_${isoDate(Math.floor(Date.now() / 1000))}.png`));
  }

  // ── 원화마켓 스테이블코인 거래대금 ─────────────────────────
  // 조 단위는 "1.6조", 억 단위는 "1,634억" — 국내 독자가 읽는 단위로.
  const krwK = (v) => v == null ? "—" : v >= 1e12 ? (v / 1e12).toFixed(2) + "조"
    : v > 0 && v < 1e8 ? "<1억" : Math.round(v / 1e8).toLocaleString("ko-KR") + "억";
  // 원화 거래대금 카드 — 발행 현황 '발행잔액·순증감률' 카드와 같은 구성:
  // 자산 토글(USDT+USDC·USDT·USDC) · 표시 대상(합계·거래소별) · 기간(1M·3M·6M) · CSV · PNG.
  const KV = { data: null, metric: "all", pick: "__all__", days: 0, fx: null, exName: {}, bound: false };
  const KV_ASSETS = ["USDT", "USDC"];
  // 2026-08-24 디지털엑스 원화마켓 거래수수료 1년 무료 시행(뉴시스 2026-08-23 보도) — 비중 비교 기준일
  const KV_EVENT = { date: "2026-08-24", ex: "digitalx", label: "디지털엑스 수수료 무료 시행" };

  // 하루치 행에서 (거래소, 자산) 선택에 맞는 금액
  function kvVal(row, pick, metric) {
    const exs = pick === "__all__" ? Object.keys(row.by) : [pick];
    let v = 0;
    exs.forEach((ex) => {
      const b = row.by[ex] || {};
      (metric === "all" ? KV_ASSETS : [metric]).forEach((a) => { v += b[a] || 0; });
    });
    return v;
  }
  const kvFull = () => (KV.data ? KV.data.daily.filter((d) => !d.partial) : []);
  const kvToT = (d) => Math.floor(new Date(d + "T00:00:00Z").getTime() / 1000);

  function renderKrwVolume(k, fxKrw) {
    if (!k || !k.daily || !k.daily.length) return;
    const sec = $("#krv-sec");
    if (!sec) return;
    sec.hidden = false;
    const empty = $("#krv-empty");
    if (empty) empty.hidden = true;
    KV.data = k; KV.fx = fxKrw || null;
    KV.exName = {};
    (k.meta.exchanges || []).forEach((e) => { KV.exName[e.id] = e.name; });

    // 표시 대상 목록
    const sel = $("#kv-pick");
    if (sel && !KV.bound) {
      sel.innerHTML = `<option value="__all__">국내 ${(k.meta.exchanges || []).length}곳 합계</option>`
        + (k.meta.exchanges || []).map((e) => `<option value="${esc(e.id)}">${esc(e.name)}</option>`).join("");
    }
    bindKvTools();
    drawKv();
    renderKvShare();
    renderKvFacts();

    const s = k.summary || {};
    // 직전 값으로 이어 쓴 쌍(carried)과 아예 빠진 쌍을 나눠 적는다.
    const carried = (k.meta.carried || []);
    const carriedKey = new Set(carried.map((c) => `${c.exchange}:${c.asset}`));
    // 거래 중단 거래소(etl/kr_exchanges.json service_halt)는 '수집 실패'가 아니라 중단으로 적는다.
    const haltedEx = (k.meta.exchanges || []).filter((e) => e.service_halt);
    const haltedId = new Set(haltedEx.map((e) => e.id));
    const halted = haltedEx.map((e) => `${e.name}(${String(e.service_halt.since || "").slice(5, 10)}~)`);
    const fails = Object.entries(k.meta.status || {}).filter(([ex]) => !haltedId.has(ex)).flatMap(([ex, st]) =>
      Object.entries(st).filter(([a, v]) => v !== "ok" && !carriedKey.has(`${ex}:${a}`)).map(([a]) => `${KV.exName[ex] || ex} ${a}`));
    $("#kv-foot").textContent = `출처: ${k.meta.source} · 갱신 ${fmtTime(k.meta.generated_at)}`
      + (carried.length ? ` · 이번 수집 실패, 직전 값으로 이어 계산: ${carried.map((c) => `${KV.exName[c.exchange] || c.exchange} ${c.asset}(${c.last_date}까지)`).join(", ")} — 그 뒤 날짜는 다시 받을 때 채웁니다` : "")
      + (fails.length ? ` · 이번 수집 실패: ${fails.join(", ")}(업비트·빗썸·코인원 중 하나라도 빠진 날은 표시하지 않음)` : "")
      + (halted.length ? ` · ${halted.join("·")}: 거래 중단 중이라 중단 뒤 거래대금이 없습니다` : "")
      + ". 디지털엑스(옛 코빗)·고팍스는 일봉에 원화 거래대금이 없어 거래량 × 종가로 어림했습니다. 업비트·코인원·고팍스 일봉은 한국시간 오전 9시, 빗썸·디지털엑스는 자정에 하루가 바뀌어, 오전 9시 전에는 어제 날짜도 진행 중으로 보고 제외합니다.";
    if (s.avg30_krw) {
      const usdAmt = s.avg30_krw / (KV.fx || 1350); // 문장용 어림(기준환율) — 정확한 값은 카드 수치
      setLead("krv", `최근 30일 국내 원화마켓에서 USDT·USDC 가 하루 평균 ${bold("₩" + krwK(s.avg30_krw))}(약 $${usdR(usdAmt)}) 거래됐습니다`
        + (s.chg30_pct != null ? ` — 직전 30일보다 ${bold(signed(s.chg30_pct, 1, "%"))}.` : "."));
    }

    // 주요 신호: 최근 완결일 거래대금이 30일 평균의 2배 이상이면 '참고'
    const full = kvFull();
    const last = full[full.length - 1];
    const prev30 = full.slice(-31, -1);
    const avgPrev = prev30.length ? prev30.reduce((a, d) => a + d.total_krw, 0) / prev30.length : null;
    putSignals("krv", last && avgPrev && last.total_krw >= 2 * avgPrev ? [{
      sev: "info", tab: "flow", target: "krv-sec", label: "원화 거래대금 급증",
      html: `원화마켓 스테이블코인 거래대금 ${bold("₩" + krwK(last.total_krw))} — 직전 30일 평균의 ${bold((last.total_krw / avgPrev).toFixed(1) + "배")} <span class="sig-dim">· ${esc(last.date)}</span>`,
    }] : []);
  }

  function drawKv() {
    const full = kvFull();
    if (!full.length) return;
    const series = full.map((d) => ({ date: d.date, v: kvVal(d, KV.pick, KV.metric), row: d }));
    const cut = KV.days ? series.slice(-KV.days) : series;
    const who = KV.pick === "__all__" ? `국내 ${Object.keys(KV.exName).length}곳` : (KV.exName[KV.pick] || KV.pick);
    const what = KV.metric === "all" ? "USDT+USDC" : KV.metric;
    document.querySelectorAll("#kv-range .range-btn").forEach((b) =>
      b.setAttribute("aria-pressed", String((Number(b.dataset.days) || 0) === KV.days)));
    document.querySelectorAll("#kv-seg .seg-btn").forEach((b) =>
      b.setAttribute("aria-pressed", String(b.dataset.metric === KV.metric)));

    // 상단 값: 최근 완결일 · 표시 기간 일평균 · 그 앞 같은 길이 기간 대비
    const last = cut[cut.length - 1];
    const avg = cut.reduce((a, p) => a + p.v, 0) / cut.length;
    const before = series.slice(-cut.length * 2, -cut.length);
    const avgB = before.length === cut.length ? before.reduce((a, p) => a + p.v, 0) / before.length : null;
    $("#kv-tk-label").textContent = `${who} · ${what} 거래대금`;
    $("#kv-tk-value").textContent = "₩" + krwK(last.v);
    $("#kv-tk-sub").textContent = `${last.date} 하루 · ${cut.length}일 일평균 ₩${krwK(avg)}`
      + (avgB ? ` · 직전 ${cut.length}일 대비 ${signed((avg / avgB - 1) * 100, 1, "%")}` : "");
    $("#kv-cap").textContent = `${who} ${what} 일별 거래대금`;
    $("#kv-hint").textContent = KV.pick === "digitalx" || KV.pick === "gopax" ? "거래량 × 종가 어림" : "";

    const height = chartHeight();
    const box = { height, hMin: 200, hMax: Math.round(height * 1.5) };
    lineChart($("#chart-krv"), cut.map((p) => ({ t: kvToT(p.date), v: p.v })), {
      ...box, color: "var(--accent)", label: `${who} ${what} 일별 거래대금`, interactive: true, fillGradient: true,
      fmt: (x) => krwK(x),
      tipRows: (p) => {
        const d = KV.data.daily.find((r) => r.date === isoDate(p.t));
        if (!d) return [["거래대금", "₩" + krwK(p.v), "is-main"]];
        const rows = [[`${who} ${what}`, "₩" + krwK(p.v), "is-main"]];
        const exs = KV.pick === "__all__" ? Object.keys(KV.exName) : [KV.pick];
        exs.forEach((id) => {
          const b = d.by[id];
          if (!b) return;
          rows.push([KV.exName[id], `USDT ${krwK(b.USDT || 0)} · USDC ${krwK(b.USDC || 0)}`, ""]);
        });
        // 같은 날 USDT 김치프리미엄(김치프리미엄 탭의 일별 이력)
        const ph = PREM_HIST && (PREM_HIST.points_usdt || []).find((q) => q.date === d.date);
        if (ph) rows.push(["USDT 프리미엄", signed(ph.premium_pct, 2, "%"), "is-spread"]);
        return rows;
      },
    });
  }

  function downloadKvCsv() {
    if (!KV.data) return;
    const ids = Object.keys(KV.exName);
    const head = ["날짜", "합계(원)", ...ids.flatMap((id) => KV_ASSETS.map((a) => `${KV.exName[id]} ${a}(원)`)), "어림 포함", "진행 중"];
    const lines = [head.join(",")];
    KV.data.daily.forEach((d) => {
      lines.push([d.date, d.total_krw, ...ids.flatMap((id) => KV_ASSETS.map((a) => (d.by[id] || {})[a] ?? "")),
        ids.some((id) => (id === "digitalx" || id === "gopax") && d.by[id]) ? "디지털엑스·고팍스=거래량×종가" : "",
        d.partial ? "예" : ""].join(","));
    });
    // BOM 을 붙여야 엑셀에서 한글 머리글이 깨지지 않는다.
    saveBlob(new Blob(["\ufeff" + lines.join("\r\n") + "\r\n"], { type: "text/csv;charset=utf-8" }),
      `stablecoin-monitor_krw-volume_${isoDate(Math.floor(Date.now() / 1000))}.csv`);
  }

  function bindKvTools() {
    if (KV.bound) return;
    KV.bound = true;
    document.querySelectorAll("#kv-range .range-btn").forEach((b) =>
      b.addEventListener("click", () => { KV.days = Number(b.dataset.days) || 0; drawKv(); }));
    document.querySelectorAll("#kv-seg .seg-btn").forEach((b) =>
      b.addEventListener("click", () => { if (b.dataset.metric !== KV.metric) { KV.metric = b.dataset.metric; drawKv(); } }));
    const sel = $("#kv-pick");
    if (sel) sel.addEventListener("change", () => { KV.pick = sel.value; drawKv(); });
    const csv = $("#kv-csv-dl");
    if (csv) csv.addEventListener("click", downloadKvCsv);
    const png = $("#kv-png-dl");
    if (png) png.addEventListener("click", () => exportChartPng($("#chart-krv"),
      `stablecoin-monitor_krw-volume_${KV.pick === "__all__" ? "all" : KV.pick}_${KV.metric}_${isoDate(Math.floor(Date.now() / 1000))}.png`));
  }

  // 거래소별 비중: 최근 30일과 직전 30일 비교(%p)
  function renderKvShare() {
    const el = $("#kv-share-bars");
    if (!el) return;
    const full = kvFull();
    const shareOf = (rows) => {
      const tot = rows.reduce((a, d) => a + d.total_krw, 0) || 1;
      const o = {};
      Object.keys(KV.exName).forEach((id) => {
        o[id] = rows.reduce((a, d) => a + KV_ASSETS.reduce((x, s) => x + ((d.by[id] || {})[s] || 0), 0), 0) / tot * 100;
      });
      return o;
    };
    const now = shareOf(full.slice(-30)), prev = full.length >= 60 ? shareOf(full.slice(-60, -30)) : null;
    const items = Object.keys(KV.exName).map((id) => ({ id, v: now[id], d: prev ? now[id] - prev[id] : null }))
      .sort((a, b) => b.v - a.v);
    const max = Math.max(...items.map((x) => x.v), 1);
    el.innerHTML = items.map((x) => `<div class="bar-r">
      <span class="bar-l">${esc(KV.exName[x.id])}</span>
      <span class="bar-n">${x.v >= 1 ? x.v.toFixed(1) : "<1"}%${x.d != null ? `<span style="color:var(--dim)"> · 직전 30일 대비 ${signed(x.d, 1, "%p")}</span>` : ""}</span>
      <span class="bar-t"><span class="bar-f" style="width:${(x.v / max * 100).toFixed(1)}%"></span></span>
    </div>`).join("");
    // 디지털엑스 수수료 무료 시행 전후 30일 비중
    const ev = KV_EVENT;
    const before = full.filter((d) => d.date < ev.date).slice(-30), after = full.filter((d) => d.date >= ev.date).slice(0, 30);
    $("#kv-share-note").textContent = before.length >= 20 && after.length >= 20 && KV.exName[ev.ex]
      ? `${KV.exName[ev.ex]} 비중: ${ev.label}(${ev.date}) 이전 30일 ${shareOf(before)[ev.ex].toFixed(1)}% → 이후 30일 ${shareOf(after)[ev.ex].toFixed(1)}%.`
      : "";
  }

  // 요일·급증·프리미엄 관계를 데이터에서 계산해 몇 줄로 보여 준다
  function renderKvFacts() {
    const el = $("#kv-facts");
    if (!el) return;
    const full = kvFull();
    const facts = [];
    // 급증일: 직전 30일 평균의 2배 이상
    const spikes = [];
    for (let i = 30; i < full.length; i++) {
      const avg = full.slice(i - 30, i).reduce((a, d) => a + d.total_krw, 0) / 30;
      if (full[i].total_krw >= 2 * avg) spikes.push({ d: full[i], x: full[i].total_krw / avg });
    }
    const top = full.slice().sort((a, b) => b.total_krw - a.total_krw)[0];
    if (top) facts.push(`관측 기간(${full.length}일) 최대는 <b>${esc(top.date)}</b> ₩${krwK(top.total_krw)}입니다.`);
    facts.push(spikes.length
      ? `직전 30일 평균의 2배를 넘은 날이 <b>${spikes.length}일</b> 있었고, 가장 최근은 ${esc(spikes[spikes.length - 1].d.date)}(${spikes[spikes.length - 1].x.toFixed(1)}배)입니다.`
      : "직전 30일 평균의 2배를 넘은 날은 없었습니다.");
    // 주말 대 평일(한국시간 일자 기준)
    const dow = (d) => new Date(d + "T00:00:00Z").getUTCDay();
    const wk = full.filter((d) => dow(d.date) % 6 !== 0), we = full.filter((d) => dow(d.date) % 6 === 0);
    if (wk.length && we.length) {
      const a = wk.reduce((x, d) => x + d.total_krw, 0) / wk.length, b = we.reduce((x, d) => x + d.total_krw, 0) / we.length;
      facts.push(`주말 하루 평균은 평일의 <b>${(b / a * 100).toFixed(0)}%</b> 수준입니다(평일 ₩${krwK(a)} · 주말 ₩${krwK(b)}).`);
    }
    // USDT 김치프리미엄(절댓값)과의 상관
    const ph = (PREM_HIST && PREM_HIST.points_usdt) || [];
    const pm = {};
    ph.forEach((q) => { pm[q.date] = Math.abs(q.premium_pct); });
    const pairs = full.filter((d) => pm[d.date] != null).map((d) => [d.total_krw, pm[d.date]]);
    if (pairs.length >= 60) {
      const n = pairs.length, mx = pairs.reduce((a, p) => a + p[0], 0) / n, my = pairs.reduce((a, p) => a + p[1], 0) / n;
      let sxy = 0, sxx = 0, syy = 0;
      pairs.forEach(([x, y]) => { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; syy += (y - my) ** 2; });
      const r = sxy / Math.sqrt(sxx * syy);
      const word = Math.abs(r) >= 0.5 ? "뚜렷한" : Math.abs(r) >= 0.3 ? "약한" : "거의 없는";
      facts.push(`거래대금과 USDT 프리미엄 크기(절댓값)의 상관계수는 <b>${r.toFixed(2)}</b>(${n}일)로 ${word} 관계입니다. 프리미엄이 벌어질 때 원화↔테더 전환이 늘어나는지 보는 참고치이며 인과는 아닙니다.`);
    }
    el.innerHTML = facts.map((f) => `<li>${f}</li>`).join("");
  }

  // ── 감시목록 종목(JPYC 등)의 원화마켓 일별 거래 ─────────────────────
  // krw_volume.json 의 watch_daily(국내 원화마켓에 상장된 감시목록 종목만). USDT·USDC 합계와 섞지 않는다.
  const KVW_UNIT = { JPY: "1엔", KRW: "1원", USD: "1달러", EUR: "1유로" };
  function renderKvWatch(w, share, snap) {
    const box = $("#kvw");
    if (!box) return;
    const assets = Object.entries((w && w.assets) || {}).filter(([, a]) => a && (a.daily || []).length);
    if (!assets.length) { box.hidden = true; return; }
    box.hidden = false;
    const exName = (KV.exName && Object.keys(KV.exName).length) ? KV.exName : {};
    const rows = (snap && snap.watchlist && snap.watchlist.rows) || [];
    // 소형 종목이라 억 단위 반올림(krwK)은 너무 거칠다 — 억은 소수 한 자리, 1억 미만은 만 원 단위
    const krwS = (v) => v == null ? "—" : v <= 0 ? "0" : v >= 1e12 ? (v / 1e12).toFixed(2) + "조"
      : v >= 1e8 ? (v / 1e8).toFixed(1) + "억" : v >= 1e4 ? Math.round(v / 1e4).toLocaleString("ko-KR") + "만" : Math.round(v) + "";
    const krw = (v) => v == null ? "—" : "₩" + krwS(v);
    const won = (v) => v == null ? "—" : v.toLocaleString("ko-KR", { minimumFractionDigits: 2, maximumFractionDigits: 4 }) + "원";
    $("#kvw-body").innerHTML = assets.map(([sym], i) =>
      `<div class="kvw-asset"><p class="kvw-lead" id="kvw-lead-${i}"></p>
        <div id="chart-kvw-${i}" class="chart-plot"></div>
        <div class="tablewrap"><table class="kvw-tbl" id="kvw-tbl-${i}"><caption class="sr">${esc(sym)} 최근 7일 원화마켓 거래</caption>
          <thead><tr><th scope="col">날짜</th><th scope="col" class="num">거래대금</th><th scope="col" class="num">원화 종가</th></tr></thead>
          <tbody></tbody></table></div></div>`).join("");
    assets.forEach(([sym, a], i) => {
      const m = a.summary || {};
      const cur = a.peg_currency || "";
      const exs = (a.exchanges || []).map((e) => exName[e] || e).join("·");
      const sh = share && share.assets && share.assets[sym];
      const wr = rows.find((r) => String(r.symbol || "").toUpperCase() === sym);
      const parts = [];
      parts.push(`<b>${esc(sym)}</b>(${esc(exs)} 원화마켓) — 최근 완결일 ${esc(m.last_full_date || "—")} 거래대금 <b>${krw(m.last_full_krw)}</b>`
        + (m.avg30_krw != null ? `, 최근 ${Math.min(30, m.days || 0)}일 일평균 ${krw(m.avg30_krw)}` : "")
        + (m.chg30_pct != null ? `(직전 30일 대비 ${signed(m.chg30_pct, 1, "%")})` : "") + "."
        + (m.history_complete === false && m.first_date ? ` 일봉은 ${esc(m.first_date)}부터 ${m.days}일치입니다(그 전에는 거래 없음)` : "")
        + (() => {
          // 이력이 짧으면 차트는 최근 30일만 그리고, 그 앞(거래 시작 직후)은 평균만 문장으로 남긴다
          const f = (a.daily || []).filter((d) => !d.partial);
          if (m.history_complete !== false || f.length <= 30) return m.history_complete === false && m.first_date ? "." : "";
          const early = f.slice(0, -30);
          const avg = early.reduce((x, d) => x + d.krw, 0) / early.length;
          return ` — 거래 시작 직후 ${early.length}일(${esc(early[0].date)}~${esc(early[early.length - 1].date)})은 일평균 ${krw(avg)}였습니다(차트는 최근 30일).`;
        })());
      if (sh && sh.share_pct != null)
        parts.push(`최근 24시간 국내 원화마켓 거래는 전 세계 ${esc(sym)} 거래대금의 <b>${sh.share_pct.toFixed(1)}%</b>입니다.`);
      if (m.close_dev_bp != null)
        parts.push(`원화 종가 ${won(m.close_krw)}는 ${esc(KVW_UNIT[cur] || "1 " + cur)}의 원화 값(${won(m.krw_per_unit)}, ${esc(w.fx_date || "")} 기준환율)보다 `
          + `${signed(m.close_dev_bp, 1)}bp 벗어나 있습니다`
          + (m.close_dev_bp_ex_premium != null
            ? `. 원화 호가에 섞인 국내 웃돈(같은 환율 기준 USDT 김치프리미엄 ${signed(m.usdt_premium_pct, 2, "%")})을 걷어내면 <b>${signed(m.close_dev_bp_ex_premium, 1)}bp</b>입니다`
            : "")
          + (wr && wr.dev_bp_local != null ? ` — 달러 가격을 거친 계기판 편차는 ${signed(wr.dev_bp_local, 1)}bp.` : "."));
      $("#kvw-lead-" + i).innerHTML = parts.join(" ");
      const full = (a.daily || []).filter((d) => !d.partial);
      const cut = m.history_complete === false ? full.slice(-30) : full.slice(-90);
      lineChart($("#chart-kvw-" + i), cut.map((d) => ({ t: kvToT(d.date), v: d.krw })), {
        height: 110, hMin: 150, hMax: 220, color: "var(--accent)", label: `${sym} 원화마켓 일별 거래대금`,
        interactive: true, fmt: (x) => krwS(x), empty: "표시할 일별 거래가 아직 없습니다.",
        tipRows: (p) => {
          const d = full.find((r) => r.date === isoDate(p.t));
          const out = [[`${sym} 거래대금`, krw(p.v), "is-main"]];
          if (d) Object.entries(d.close || {}).forEach(([e, c]) => out.push([`${exName[e] || e} 종가`, won(c), ""]));
          return out;
        },
      });
      $(`#kvw-tbl-${i} tbody`).innerHTML = full.slice(-7).reverse().map((d) => {
        const closes = Object.values(d.close || {});
        return `<tr><td>${esc(d.date)}</td><td class="num">${krw(d.krw)}</td><td class="num">${closes.length ? closes.map(won).join(" / ") : "—"}</td></tr>`;
      }).join("");
    });
    const bad = Object.entries((w && w.status) || {}).filter(([, v]) => v !== "ok").map(([k]) => k);
    $("#kvw-note").textContent = "원화 종가 편차 = 원화 종가 ÷ (그 통화 1단위의 원화 값) − 1. 원화 값은 중앙은행 기준환율(Frankfurter)의 달러 교차환율이라 "
      + "종가와 시각이 달라 수십 bp 는 시차일 수 있습니다. 원화 호가에는 국내 시장 전체의 웃돈(김치프리미엄)이 섞이므로, 외화 페그 종목은 같은 환율로 잰 USDT 프리미엄을 걷어낸 값이 페그 판단에 더 가깝습니다. 상장 종목은 거래지원 목록(listings.json)을 따라 자동으로 바뀝니다."
      + (bad.length ? ` 이번 수집 실패: ${bad.join(", ")}.` : "");
  }

  // ── 디페그 사건 기록 ───────────────────────────────────────
  function renderDepeg(d) {
    if (!d || !((d.open || []).length || (d.closed || []).length)) return;
    $("#dp-sec").hidden = false;
    const btn = $("#dp-all");
    // KST "MM-DD HH시"(같은 해가 아니면 연도 포함)
    const dt = (s) => {
      if (!s) return "—";
      const k = new Date(new Date(s).getTime() + 9 * 3.6e6).toISOString();
      const yr = k.slice(0, 4) !== new Date().toISOString().slice(0, 4) ? k.slice(2, 4) + "-" : "";
      return `${yr}${k.slice(5, 10)} ${k.slice(11, 13)}시`;
    };
    let limit = 12;
    // 기호가 대소문자만 다르거나 같은 다른 종목(예: Falcon USDf·Astherus USDF)은 이름을 붙여 구분한다.
    const ids = {};
    [...(d.open || []), ...(d.closed || [])].forEach((e) => {
      const k = String(e.symbol || "").toUpperCase();
      (ids[k] = ids[k] || new Set()).add(String(e.id));
    });
    const dupName = (e) => (ids[String(e.symbol || "").toUpperCase()] || new Set()).size > 1 && e.name && e.name !== e.symbol;
    const symOf = (e) => dupName(e) ? `${e.symbol}(${e.name})` : e.symbol;
    const dur = (h) => h == null ? "—" : h >= 48 ? (h / 24).toFixed(1) + "일" : h + "시간";
    // 이탈 중 발행잔액 변화(시작 → 마지막 관측). 5% 넘게 움직였을 때만 — 이탈한 채 빠져나가면 상환 압력(2026-10-28)
    // 사건 도중 원천 집계가 바뀐 종목(source_break, 2026-11-20 FRAX)은 단절 뒤 첫 관측부터만 잰다 — 시작과 비교하면 집계 변경이 상환처럼 보인다
    const supplyChg = (e) => {
      const sb = e.source_break;
      const base = sb && sb.base_mcap_usd > 0 ? sb.base_mcap_usd : e.start_mcap_usd;
      if (!(base > 0) || !(e.last_mcap_usd > 0)) return sb ? `<span class="att-sub" title="${esc("원천 집계 방식이 " + dt(sb.since) + " 바뀌어 사건 시작 때 발행잔액과 비교하지 않습니다")}">원천 집계 변경(${esc(dt(sb.since))})</span>` : "";
      const c = e.last_mcap_usd / base - 1;
      if (sb) {
        const raw = e.start_mcap_usd > 0 ? " · 사건 시작 $" + usd(e.start_mcap_usd) + " 과 비교한 값(" + signed((e.last_mcap_usd / e.start_mcap_usd - 1) * 100, 0, "%") + ")은 집계 변경이 섞여 쓰지 않음" : "";
        return `<span class="att-sub" title="${esc("원천 집계 방식 변경 " + dt(sb.since) + (sb.kind === "confirmed" ? "(출처 확인)" : "(의심)") + " · 변경 뒤 첫 관측 $" + usd(base) + " → 마지막 관측 $" + usd(e.last_mcap_usd) + raw)}">원천 집계 변경(${esc(dt(sb.since))})${Math.abs(c) >= 0.05 ? " · 이후 발행 " + signed(c * 100, 0, "%") : ""}</span>`;
      }
      if (Math.abs(c) < 0.05) return "";
      return `<span class="att-sub" title="${esc("사건 시작 발행잔액 $" + usd(e.start_mcap_usd) + " → 마지막 관측 $" + usd(e.last_mcap_usd))}">이탈 중 발행 ${signed(c * 100, 0, "%")}</span>`;
    };
    // 일시 복귀(2026-12-23, rule_rev 3): 주의선 안으로 잠깐 돌아왔다가 하루 안에 같은 방향으로 다시 넘은 횟수
    const gapH = (d.meta && d.meta.merge_gap_h) || 24;
    const returnsNote = (e) => e.returns > 0
      ? `<span class="att-sub" title="${esc("주의선 안으로 잠깐 돌아왔다가 " + gapH + "시간 안에 같은 방향으로 다시 넘어 같은 사건으로 이었습니다. 마지막 일시 복귀 " + dt(e.last_return_at) + (e.last_return_bp != null ? " (" + signed(e.last_return_bp, 0, "bp") + ")" : "") + ". 지속시간에는 돌아와 있던 시간도 들어갑니다.")}">일시 복귀 ${e.returns}회</span>`
      : "";
    const draw = () => {
      const all = btn.getAttribute("aria-pressed") === "true";
      const rows = [...(d.open || []), ...(d.closed || [])]
        .filter((e) => e.open || all || (e.runs || 1) >= 2 || e.severity === "breach");
      const more = $("#dp-more");
      if (more) { more.hidden = rows.length <= limit; more.textContent = `더 보기 (${rows.length - limit}건)`; }
      $("#dp-tbl tbody").innerHTML = rows.slice(0, limit).map((e) => {
        const g = Math.abs(e.peak_bp) >= 100 ? "breach" : "watch";
        return `<tr>
          <td><span class="tsym">${esc(e.symbol)}</span>${dupName(e) ? `<span class="tname">${esc(e.name)}</span>` : ""}${e.systemic ? '<span class="att-sub">시장 영향 종목</span>' : ""}</td>
          <td>${esc(dt(e.started_at))}</td>
          <td>${e.open ? `<span class="pill is-${g} t-${g}">진행 중</span><span class="att-sub">지금 ${signed(e.last_bp, 0, "bp")}</span>` : esc(dt(e.ended_at)) + (e.end_reason && e.end_reason !== "복귀" ? `<span class="att-sub">${esc(e.end_reason)}</span>` : "")}${returnsNote(e)}${supplyChg(e)}</td>
          <td class="num">${dur(e.duration_h)}</td>
          <td class="num t-${g}" title="${esc("최대 시각 " + dt(e.peak_at) + (e.peak_mcap_usd ? " · 당시 발행잔액 $" + usd(e.peak_mcap_usd) : ""))}">${signed(e.peak_bp, 0, "bp")}</td>
          <td class="num">${e.runs || 1}회</td>
        </tr>`;
      }).join("") || `<tr><td colspan="6">기록된 사건이 없습니다.</td></tr>`;
      tipify($("#dp-tbl"));
    };
    btn.onclick = () => { btn.setAttribute("aria-pressed", btn.getAttribute("aria-pressed") === "true" ? "false" : "true"); limit = 12; draw(); };
    const moreBtn = $("#dp-more");
    if (moreBtn) moreBtn.onclick = () => { limit += 25; draw(); };
    draw();
    const since = d.meta && d.meta.since ? d.meta.since.slice(0, 10) : "";
    const big = [...(d.open || []), ...(d.closed || [])].filter((e) => Math.abs(e.peak_bp) >= 100 && (e.runs || 1) >= 2);
    setLead("dp", `진행 중인 이탈 ${bold((d.open || []).length + "건")}`
      + ((d.open || []).length ? ` — ${(d.open || []).slice(0, 3).map((e) => bold(symOf(e)) + `(최대 ${signed(e.peak_bp, 0, "bp")}, ${dur(e.duration_h)})`).join("·")}` : "")
      + `. ${since ? since + " 이후 " : ""}두 회차 이상 이어진 100bp 넘는 사건은 ${bold(big.length + "건")}입니다.`);
    $("#dp-note").textContent = ((d.meta && d.meta.rule) || "") + ". 과거 기록은 저장소에 남은 회차별 스냅숏을 지금 규칙(이자부 상품·액면 계상·오래된 가격 제외, 2026-10-28 이어 보기 규칙, 2026-12-23 일시 복귀 잇기)으로 다시 재생해 만든 것이라, 당시 화면 판정과 다를 수 있습니다. ‘일시 복귀’는 주의선 안으로 잠깐 돌아왔다가 하루 안에 같은 방향으로 다시 벗어나 같은 사건으로 이은 횟수입니다. '이탈 중 발행'은 사건 시작 때보다 발행잔액이 얼마나 줄거나 늘었는지(5% 이상만)입니다. 사건 도중 원천 집계 방식이 바뀐 종목은 '원천 집계 변경'으로 표시하고 변경 뒤 첫 관측부터만 잽니다. 기본으로는 두 회차 이상 이어졌거나 100bp 넘은 사건만 보입니다.";
  }

  // ── 이번 주 요약 ──────────────────────────────────────────
  function renderWeekly(w) {
    if (!w || !(w.lines || []).length) return;
    $("#wk-sec").hidden = false;
    $("#wk-lines").innerHTML = w.lines.map((x) => `<li>${esc(x)}</li>`).join("");
    $("#wk-meta").textContent = `${fmtTime(w.window.from)} ~ ${fmtTime(w.window.to)}`;
    const btn = $("#wk-copy");
    btn.onclick = async () => {
      try { await navigator.clipboard.writeText(w.markdown); btn.textContent = "복사했습니다"; }
      catch (e) { btn.textContent = "복사 실패 — 직접 선택해 복사하세요"; }
      setTimeout(() => { btn.textContent = "보고용 문단 복사(마크다운)"; }, 2500);
    };
  }

  // ── 규제 요건 비교 ─────────────────────────────────────────
  const EX_KO = { upbit: "업비트", bithumb: "빗썸", coinone: "코인원", digitalx: "디지털엑스", gopax: "고팍스" };
  // 브리지 의존도(data/bridges.json, 2026-10-16)
  const BRIDGE_KO = {
    bsc: "바이낸스 브리지(Binance-Peg)", layerzero: "LayerZero", wormhole: "Wormhole", allbridge: "Allbridge",
    arbitrum: "Arbitrum 공식 브리지", optimism: "Optimism 공식 브리지", polygon: "Polygon PoS 브리지",
    base: "Base 공식 브리지", axelar: "Axelar", "not-found": "출처 미상",
    multichain: "Multichain(2023년 7월 해킹 후 운영 중단)",
  };
  // 원천이 브리지 이름 대신 컨트랙트 주소를 적은 경우(예: TON) 앞뒤만 보인다.
  const bridgeName = (b) => BRIDGE_KO[b] || (String(b).length > 24 ? `주소 ${String(b).slice(0, 6)}…${String(b).slice(-4)}` : b);
  const BRIDGE_DEFUNCT = new Set(["multichain"]);
  const pct1 = (x) => (x == null ? "—" : (x * 100 >= 99.95 ? "100" : (x * 100).toFixed(1)) + "%");
  function renderBridges(d) {
    if (!d || !(d.chains || []).length) return;
    $("#br-sec").hidden = false;
    // 큰 체인만 표에 두고 작은 체인은 한 줄로 묶는다(전체는 아래 종목·체인별 상세).
    const MAIN_MIN = 50e6;
    const main = d.chains.filter((c) => c.bridged_usd >= MAIN_MIN);
    const rest = d.chains.filter((c) => c.bridged_usd < MAIN_MIN);
    $("#br-chain-tbl tbody").innerHTML = main.map((c) => `<tr>
      <td>${esc(c.chain)}</td>
      <td class="num">$${usd(c.bridged_usd)}</td>
      <td class="num">${pct1(c.share)}</td>
      <td>${(c.bridges || []).map((b) => `${esc(bridgeName(b.bridge))} <span class="att-sub-i">$${usd(b.usd)}</span>`).join("<br>")}</td>
      <td>${[...new Set(c.assets || [])].map((x) => `<span class="tsym">${esc(x)}</span>`).join(" ")}</td>
    </tr>`).join("") + (rest.length ? `<tr class="br-rest"><td>그 밖의 ${rest.length}개 체인</td>
      <td class="num">$${usd(rest.reduce((a, c) => a + c.bridged_usd, 0))}</td><td class="num">—</td>
      <td colspan="2"><span class="att-sub-i">체인당 $${usd(MAIN_MIN)} 미만 — 아래 ‘종목·체인별 상세’에 모두 있습니다</span></td></tr>` : "");
    const rows = [];
    (d.assets || []).forEach((a) => (a.rows || []).forEach((r) => rows.push({ ...r, symbol: a.symbol, fresh: a.fresh })));
    rows.sort((x, y) => y.bridged_usd - x.bridged_usd);
    $("#br-tbl tbody").innerHTML = rows.map((r) => `<tr>
      <td><span class="tsym">${esc(r.symbol)}</span>${r.fresh === false ? ' <span class="att-sub-i">전날 값</span>' : ""}</td>
      <td>${esc(r.chain)}</td>
      <td class="num">$${usd(r.bridged_usd)}</td>
      <td class="num">${pct1(r.share)}</td>
      <td>${(r.bridges || []).map((b) => `${esc(bridgeName(b.bridge))} ← ${esc(b.from)} <span class="att-sub-i">$${usd(b.usd)}</span>`).join("<br>")}${r.bridges_more ? `<br><span class="att-sub-i">외 ${r.bridges_more}건</span>` : ""}</td>
    </tr>`).join("");
    const tot = d.chains.reduce((a, c) => a + c.bridged_usd, 0);
    const top = d.chains[0];
    const full = d.chains.filter((c) => c.share != null && c.share >= 0.99).map((c) => c.chain);
    setLead("br", `발행잔액 상위 종목 가운데 다른 체인에서 브리지로 들어온 스테이블코인은 ${bold("$" + usd(tot))}입니다. 가장 큰 곳은 ${bold(top.chain)}로 ${bold("$" + usd(top.bridged_usd))}이며 대부분 ${esc(bridgeName((top.bridges[0] || {}).bridge || ""))} 몫입니다.`
      + (full.length ? ` 해당 종목 유통량 거의 전부가 브리지 몫인 체인은 ${bold(full.length + "곳")}(${full.slice(0, 4).map(esc).join("·")} 등)입니다.` : ""));
    const dead = d.chains.flatMap((c) => (c.bridges || []).filter((b) => BRIDGE_DEFUNCT.has(b.bridge)).map((b) => ({ chain: c.chain, usd: b.usd })));
    if (dead.length) {
      $("#lead-br").innerHTML += ` 운영이 중단된 브리지(Multichain) 몫 ${dead.map((x) => `${bold(x.chain)} ${bold("$" + usd(x.usd))}`).join("·")}이 원천 유통량에 아직 남아 있습니다 — 실제로는 상환이 어려울 수 있는 물량입니다.`;
    }
    const m = d.meta || {};
    $("#br-note").textContent = `${m.rule || ""} 기준 ${m.date || "—"}(UTC, 하루 1번).`
      + (m.carried && m.carried.length ? ` 오늘 받지 못해 전날 값을 쓴 종목: ${m.carried.join(", ")}.` : "")
      + (m.negative_entries ? ` 원천에 음수로 기록된 브리지 항목 ${m.negative_entries}건은 합계에서 뺐습니다.` : "")
      + " ‘출처 미상’은 원천이 브리지를 특정하지 못한 몫입니다. 원천이 추적하지 않는 브리지·랩핑 토큰은 빠져 있습니다.";
  }

  function renderRegulatory(r) {
    if (!r || !(r.rows || []).length) return;
    $("#reg-sec").hidden = false;
    const safe = (u) => (/^https:\/\//i.test(u || "") ? u : "");
    $("#reg-fw").innerHTML = (r.frameworks || []).map((f) => `<li><b>${esc(f.name)}</b> — ${esc(f.summary)}${safe(f.source) ? ` <a href="${esc(f.source)}" rel="noopener">원문</a>` : ""}</li>`).join("");
    $("#reg-tbl tbody").innerHTML = r.rows.map((x) => {
      const m = x.mica;
      const mica = m ? `<span class="pill is-sound t-sound">등재</span><span class="att-sub">${esc(m.issuer)} · ${esc(m.authority)}(${esc(m.home)})${m.date ? " · " + esc(m.date) : ""}</span>`
        : `<span class="att-sub">등재 없음</span>`;
      const rv = x.reserves;
      const g = rv ? (rv.eligible_pct >= 99 ? "sound" : rv.eligible_pct >= 90 ? "watch" : "breach") : "unknown";
      const res = rv ? `<span class="t-${g}">${rv.eligible_pct.toFixed(rv.eligible_pct >= 99.95 || rv.eligible_pct < 10 ? 0 : 1)}%</span>`
        + (rv.non_eligible.length ? `<span class="att-sub">비적격: ${rv.non_eligible.filter((n) => n.pct >= 0.1).map((n) => esc(n.label) + " " + n.pct + "%").join(", ")}</span>` : "")
        + `<span class="att-sub">${esc(rv.as_of)} 보고서</span>` : (x.disclosure && x.disclosure.cadence ? '<span class="att-sub">구성 미입력</span>' : "—");
      const d = x.disclosure;
      const disc = !d ? "—" : d.none_reason ? `<span class="att-sub">${esc(d.none_reason)}</span>`
        : `${esc(d.cadence || "")} · ${esc(d.type || "")}<span class="att-sub">${esc(d.attestor || "")} · 기준일 ${esc(d.as_of || "")}</span>`;
      const kr = x.kr_regime ? `<span class="att-sub">국내 인가 ${esc(x.kr_regime.license || "—")} · 준비금 ${esc(x.kr_regime.reserve_bank || "—")}</span>` : "";
      return `<tr>
        <td><span class="tsym">${esc(x.symbol)}</span></td>
        <td>${esc(x.issuer)}<span class="att-sub" title="${esc(x.issuer_note || "")}">${esc(x.country)}</span>${kr}</td>
        <td>${mica}</td>
        <td class="num">${res}</td>
        <td>${disc}</td>
        <td>${(x.krw_markets || []).map((e) => esc(EX_KO[e] || e)).join("·") || "—"}</td>
      </tr>`;
    }).join("");
    tipify($("#reg-tbl"));
    const mica = r.rows.filter((x) => x.mica).map((x) => x.symbol);
    const low = r.rows.filter((x) => x.reserves && x.reserves.eligible_pct < 90);
    setLead("reg", `비교한 ${bold(r.rows.length + "종")} 가운데 EU MiCA 전자화폐토큰으로 등재된 종목은 ${mica.length ? mica.map(bold).join("·") : bold("없음")}입니다`
      + (low.length ? `. 미국 GENIUS Act 적격 자산이 아닌 준비자산(금·비트코인·담보대출 등)을 10% 넘게 가진 종목은 ${low.map((x) => bold(x.symbol) + `(적격 ${x.reserves.eligible_pct}%)`).join("·")}입니다.` : "."));
    $("#reg-note").textContent = `${r.meta.note}. EU 칸은 ESMA 임시 MiCA 등록부(EMT 발행인, ${r.meta.esma_ok ? r.meta.esma_rows + "행"
      : "이번 회차 받지 못해 " + (r.meta.esma_last_ok_at ? fmtTime(r.meta.esma_last_ok_at) + " 수집 값" : "직전 값(마지막 수집 시각 미확인)")
        + (r.meta.esma_error ? ` — ${r.meta.esma_error.replace(/^HTTP Error /, "HTTP ")}` : "")})에서 매일 자동으로 확인합니다. `
      + `${r.meta.eligible_rule}. 국내 디지털자산기본법이 시행돼 원화 스테이블코인이 발행되면 감시목록(etl/watchlist.json)에 인가 정보(kr_regime)를 적는 즉시 이 표에 들어옵니다.`;
  }

  // ── 원천 데이터 대조 (총액 2차 출처 · 공식 컨트랙트) ─────────────────
  const XC_KO = { match: "일치", unit_suspect: "단위 오류 의심", mismatch: "불일치", failed: "읽기 실패", not_found: "원천에 없음" };
  const XC_GRADE = { match: "sound", unit_suspect: "watch", mismatch: "watch", failed: "unknown", not_found: "unknown" };
  function renderCrosscheck(snap) {
    const sec = $("#xc-sec");
    if (!sec) return;
    const tc = snap.total_crosscheck, xc = snap.supply_crosscheck;
    const rows = (xc && xc.rows) || [];
    if (!tc && !rows.length) return;
    sec.hidden = false;
    const big = (v) => v == null ? "—" : v >= 1e9 ? (v / 1e9).toFixed(2) + "B" : v >= 1e6 ? (v / 1e6).toFixed(1) + "M" : Math.round(v).toLocaleString("en-US");
    if (tc) {
      $("#xc-total-wrap").hidden = false;
      const li = [];
      li.push(`이 사이트(DefiLlama 종목 합계): <b>$${usd(tc.ours_usd)}</b>`);
      if (tc.coingecko_usd) li.push(`CoinGecko ‘스테이블코인’ 분류 시가총액: <b>$${usd(tc.coingecko_usd)}</b> <span class="t-${tc.flag ? "watch" : "sound"}">(차이 ${signed(tc.gap_pct, 1, "%")})</span> — 분류 범위가 달라 몇 % 차이는 평소에도 납니다. 차이가 ±${tc.watch_pct}% 를 넘거나 갑자기 벌어지면 어느 한쪽 집계가 바뀐 것입니다.`);
      else li.push("CoinGecko 분류 시가총액: 이번 회차 받지 못함");
      if (tc.defillama_chart_usd) li.push(`DefiLlama 일별 집계(차트 끝값): <b>$${usd(tc.defillama_chart_usd)}</b> (차이 ${signed(tc.chart_gap_pct, 1, "%")}) — 같은 원천의 다른 집계. 종목 목록과 어긋나면 원천 내부의 분류 변경을 뜻합니다.`);
      $("#xc-total").innerHTML = li.map((x) => `<li>${x}</li>`).join("");
    }
    if (rows.length) {
      $("#xc-tbl-wrap").hidden = false;
      $("#xc-tbl tbody").innerHTML = rows.map((r) => {
        // scope=global: 본 체인 컨트랙트 totalSupply 가 전 체인 합계(브리지 잠금 방식)라 원천 전체와 비교
        const chains = (r.chains || []).map((c) => c.onchain_global != null
          ? `${esc(c.chain)} ${big(c.onchain_global)}(전 체인 합계) / 원천 전체 ${big(r.defillama_total)}`
          : c.status === "scaled" ? `${esc(c.chain)} 같은 배율 (원천 ${big(c.defillama)})`
          : c.onchain != null
          ? `${esc(c.chain)} ${big(c.onchain)} / ${big(c.defillama)}`
          : `${esc(c.chain)} ${c.status === "not_configured" ? "미설정" : "실패"} (원천 ${big(c.defillama)})`).join(" · ");
        const g = XC_GRADE[r.verdict] || "unknown";
        return `<tr>
          <td><span class="tsym">${esc(r.symbol || r.key)}</span><span class="tname">${esc(r.name || "")}${r.peg_currency ? " · " + esc(r.peg_currency) : ""}</span>${r.note ? `<span class="att-sub att-note">${esc(r.note)}</span>` : ""}</td>
          <td><span class="pill is-${g} t-${g}">${esc(XC_KO[r.verdict] || r.verdict)}</span>${r.applied ? `<span class="att-sub">원천 수량 × ${r.ratio} 보정</span>` : ""}${(r.chain_flags || []).length ? `<span class="att-sub t-watch">체인별 차이: ${r.chain_flags.map((f) => esc(f.chain) + " " + signed(f.gap_pct, 0, "%")).join(", ")}</span>` : ""}</td>
          <td class="num">${big(r.onchain_total)}</td>
          <td class="num">${big(r.defillama_same_chains)}</td>
          <td class="num">${r.ratio != null ? r.ratio.toLocaleString("en-US") : "—"}</td>
          <td class="num">${r.coverage != null ? (r.coverage * 100).toFixed(1) + "%" : "—"}</td>
          <td class="att-sub" title="${esc(r.address_source || "")}">${chains}</td>
        </tr>`;
      }).join("");
      tipify($("#xc-tbl"));
    }
    $("#xc-note").textContent = (xc && xc.rule ? xc.rule + ". " : "")
      + "공식 발행량에는 발행사가 아직 내보내지 않은 보관분이 섞일 수 있어, 단순 불일치만으로 원천이 틀렸다고 보지 않습니다.";
    const applied = (xc && xc.applied) || [];
    const n = rows.filter((r) => r.verdict === "unit_suspect" || r.verdict === "mismatch" || (r.chain_flags || []).length).length;
    setLead("xc", (applied.length
      ? `원천 수량을 공식 컨트랙트 기준으로 보정한 종목: ${applied.map((a) => bold(a.symbol) + `(×${a.ratio})`).join("·")}. `
      : "") + (rows.length ? `공식 컨트랙트와 대조한 ${bold(rows.length + "종")} 가운데 ${bold(n + "종")}이 원천과 다릅니다(합계 또는 체인별)` : "")
      + (tc && tc.gap_pct != null ? `${rows.length ? ", " : ""}총액은 CoinGecko 집계와 ${bold(signed(tc.gap_pct, 1, "%"))} 차이입니다.` : "."));
  }

  // ── 어테스테이션 시차 ────────────────────────────────────
  const GAP_KO = { pending: "확인 대기", unverified: "미검증", none: "보고서 없음", other: "다른 방식" };
  // 다음 보고서 예상일 = 기준일 + 공표 주기 + 그 발행사의 공표 소요일(기준일 → 공표일)
  function attDueTip(e) {
    if (!e.next_due_date) return `주의 ${e.watch_days}일 · 경보 ${e.breach_days}일(공표 주기 ${e.cadence_days || 30}일 기준)`;
    const lag = e.publish_lag_basis === "observed" ? `공표까지 걸린 ${e.publish_lag_days}일(이번 보고서 기준)` : `공표 소요 ${e.publish_lag_days}일(공표일 미기재 — 기본값)`;
    return `다음 보고서 예상 ${e.next_due_date} = 기준일 + 공표 주기 ${e.cadence_days || 30}일 + ${lag}. `
      + `예상일보다 1주 늦으면 주의(${e.watch_days}일째), 한 달 늦으면 경보(${e.breach_days}일째)`;
  }
  // 발행사 공시 페이지 확인 결과(2026-12-12): newer = 새 보고서가 이미 공표됐는데 표의 수치는 아직 옛 보고서
  function attPub(e) { return e.publication || null; }
  function attPending(e) { return !!(e.reflect_pending || (attPub(e) && attPub(e).status === "newer")); }
  function attPubSub(e) {
    const p = attPub(e);
    if (!attPending(e)) return "";
    const per = (p && p.latest_period || "").slice(0, 7);
    const label = `${per ? esc(per.replace("-", ".")) + "분 " : "새 "}보고서 공표됨 · 반영 대기`;
    return `<span class="att-sub att-pub">${p && p.latest_url ? `<a href="${esc(p.latest_url)}" rel="noopener" title="발행사 공시 페이지에서 찾은 최신 보고서">${label}</a>` : label}</span>`;
  }
  // 늦은 종목인데 발행사 페이지를 확인하지 못했으면(감시 설정 없음·확인 실패) 그 사실을 함께 적는다.
  function attUnchecked(e) { const p = attPub(e); return !p || p.status === "unknown"; }
  function attDueSub(e) {
    if (attPending(e)) return attPubSub(e);
    if (!e.next_due_date) return "";
    const od = e.overdue_days;
    return `<span class="att-sub">${od > 0 ? `예상일 ${od}일 지남${attUnchecked(e) ? " · 공표 여부 미확인" : ""}` : `다음 ${esc(e.next_due_date.slice(5).replace("-", "/"))} 예상`}</span>`;
  }
  // 경과일 칸의 색: 새 보고서가 공표돼 반영만 남은 종목은 발행사 지연이 아니므로 중립
  function attDaysTone(e) {
    if (attPending(e)) return "unknown";
    return e.days_since >= e.breach_days ? "breach" : e.days_since >= e.watch_days ? "watch" : "sound";
  }
  // 드리프트: 같은 출처(원천의 보고서 기준일 값 → 현재)로 잰 값이 있으면 그것, 없으면 보고서 발행량 대비(옛 데이터 포함)
  function attDrift(e) {
    return e.drift_graded_pct != null ? e.drift_graded_pct : e.drift_pct;
  }
  function attDriftTip(e) {
    if (e.drift_basis === "same_source" && e.source_at_report != null) {
      return `같은 출처끼리 비교: 현재 ${Math.round(e.current_circulating).toLocaleString("en-US")} ÷ 원천(DefiLlama)의 ${e.source_at_report_date} 값 `
        + `${Math.round(e.source_at_report).toLocaleString("en-US")} − 1. 보고서 발행량과 바로 비교하면 ${e.drift_pct != null ? signed(e.drift_pct, 1, "%") : "—"}`
        + (e.basis_gap_pct != null ? ` — 그 차이는 기준일에 이미 있던 집계 범위 차이(${signed(e.basis_gap_pct, 1, "%")})입니다.` : ".");
    }
    return "현재 발행량 ÷ 보고서 발행량 − 1(원천의 기준일 값이 없어 보고서와 바로 비교)";
  }
  function attGapSub(e) {
    if (e.basis_gap_pct == null || Math.abs(e.basis_gap_pct) < 1) return "";
    return `<span class="att-sub">집계 차이 ${signed(e.basis_gap_pct, 1, "%")}</span>`;
  }
  function renderAttestation(a) {
    if (!a || !a.entries || !a.entries.length) return;
    // 옛 형식 데이터(공표 주기·예상일 필드 없음)는 메타의 월간 환산값으로 본다.
    a.entries.forEach((e) => {
      if (e.watch_days == null) e.watch_days = (a.meta.thresholds && a.meta.thresholds.watch_days) || 45;
      if (e.breach_days == null) e.breach_days = (a.meta.thresholds && a.meta.thresholds.breach_days) || 75;
    });
    $("#attest-sec").hidden = false;
    $("#attest-empty").hidden = true;
    const num = (v) => (v == null ? "—" : Math.round(v).toLocaleString("en-US"));
    // 표에는 줄인 값(73.32B), 커서를 올리면 보고서 그대로의 정확한 개수
    const cmp = (v) => v == null ? "—" : v >= 1e9 ? (v / 1e9).toFixed(2) + "B" : v >= 1e6 ? (v / 1e6).toFixed(2) + "M" : num(v);
    // 정렬: 등급 나쁜 순 → 경과일 긴 순
    const rows = a.entries.slice().sort((x, y) =>
      (GRADE_RANK[y.grade] || 0) - (GRADE_RANK[x.grade] || 0) || (y.days_since || 0) - (x.days_since || 0));
    // 토큰 개수 → 달러(유로 토큰은 기준환율로) — 원화 병기용
    const toUsd = (v, e) => v == null ? null : e.reserves_currency === "EUR" ? (FX_EUR ? v / FX_EUR : null) : v;
    $("#attest-tbl tbody").innerHTML = rows.map((e) => {
      const ratio = e.reserves_total != null && e.reported_circulating ? e.reserves_total / e.reported_circulating * 100 : null;
      const dg = attDrift(e);
      const gapBig = e.basis_gap_pct != null && Math.abs(e.basis_gap_pct) >= ((a.meta.thresholds && a.meta.thresholds.basis_gap_watch_pct) || 5);
      const why = attPending(e) ? (e.grade !== "sound" ? "드리프트·집계 차이(새 보고서 반영 대기)" : "")
        : e.days_since >= e.breach_days ? "경과일 경보" : e.days_since >= e.watch_days ? "경과일 주의"
        : dg != null && Math.abs(dg) >= 3 ? "드리프트" : gapBig ? "집계 범위 차이" : e.grade !== "sound" ? "드리프트" : "";
      const cur = e.reserves_currency === "EUR" ? "€" : "$";
      return `<tr>
      <td><a class="tsym att-link" href="${esc(e.source_url)}" rel="noopener" title="원문 보고서 열기">${esc(e.symbol)}</a><span class="tname">${esc(e.issuer)}</span>${e.note ? `<span class="att-sub att-note">${esc(e.note)}</span>` : ""}</td>
      <td class="att-firm"${e.attestor_note ? ` title="${esc(e.attestor_note)}"` : ""}><span>${esc(e.attestor || "—")}</span>${e.report_type ? `<span class="att-sub">${esc(e.report_type)}</span>` : ""}</td>
      <td>${esc(e.as_of_date)}${e.cadence ? `<span class="att-sub">${esc(e.cadence)} 공표</span>` : ""}</td>
      <td class="num t-${attDaysTone(e)}"
        title="${esc(attPending(e) ? "발행사 공시 페이지에 기준일이 더 새로운 보고서가 올라와 있습니다. 표의 수치는 아직 " + e.as_of_date + " 보고서 기준입니다(수치는 사람이 옮겨 적음). " + attDueTip(e) : attDueTip(e))}">${e.days_since}일${attDueSub(e)}</td>
      <td class="num" title="${esc(num(e.reported_circulating) + (e.verify ? " — " + e.verify : ""))}">${cmp(e.reported_circulating)}${e.verified ? "" : (e.reported_circulating == null ? "" : "*")}${wonSub(toUsd(e.reported_circulating, e))}</td>
      <td class="num" title="${esc(num(e.current_circulating))} (DefiLlama)">${cmp(e.current_circulating)}${wonSub(toUsd(e.current_circulating, e))}</td>
      <td class="num t-${dg == null ? "unknown" : Math.abs(dg) >= 8 ? "breach" : Math.abs(dg) >= 3 ? "watch" : "sound"}" title="${esc(attDriftTip(e))}">${dg != null ? signed(dg, 1, "%") : "—"}${attGapSub(e)}</td>
      <td class="num"${e.reserves_total != null ? ` title="준비금 ${cur}${num(e.reserves_total)}"` : ""}>${ratio != null ? ratio.toFixed(2) + "%" : "—"}</td>
      <td><span class="pill is-${e.grade} t-${e.grade}"${why ? ` title="${why}"` : ""}>${GRADE_KO[e.grade] || e.grade}</span></td>
    </tr>`;
    }).join("");
    tipify($("#attest-tbl"));
    renderReserves(a.entries, toUsd);
    $("#attest-note").textContent = "종목명을 누르면 원문 보고서가 열립니다. 발행량은 토큰 개수(EURC 는 유로)이고, 보고 시점 발행량은 보고서 표의 기준일 값을 그대로 옮겼습니다. "
      + (FX_KRW ? `원화는 ${FX_DATE} 기준환율(1달러 ${Math.round(FX_KRW).toLocaleString()}원)로 환산한 참고값입니다. ` : "")
      + "보고서는 특정 시점의 준비금 확인이지 회계감사가 아닙니다. 드리프트는 보고 이후 성장도 포함하므로 그 자체로 부실을 뜻하지 않습니다. " + (a.meta.maintenance_note || "");

    const gaps = a.not_covered || [];
    const gw = $("#attest-gaps-wrap");
    if (gw) {
      gw.hidden = !gaps.length;
      $("#attest-gaps").innerHTML = gaps.map((g) => `<li>
        <span class="att-gap-k gap--${esc(g.kind)}">${esc(GAP_KO[g.kind] || g.kind)}</span>
        <span><b class="tsym">${esc(g.symbol)}</b> <span class="tname">${esc(g.issuer || "")}</span> — ${esc(g.reason || "")}
        ${g.source_url ? ` <a href="${esc(g.source_url)}" rel="noopener">공시 보기</a>` : ""}</span></li>`).join("");
    }

    const fresh = a.entries.filter((e) => e.days_since < e.watch_days).length;
    const pending = a.entries.filter(attPending);
    const stale = a.entries.filter((e) => e.days_since >= e.watch_days && !attPending(e));
    const big = a.entries.filter((e) => attDrift(e) != null && Math.abs(attDrift(e)) >= 8);
    const gapped = a.entries.filter((e) => e.basis_gap_pct != null && Math.abs(e.basis_gap_pct) >= ((a.meta.thresholds && a.meta.thresholds.basis_gap_watch_pct) || 5));
    // 한 문장에 쉼표로 이어 붙이면 읽기 어려워 사실 하나에 한 문장씩 쓴다.
    const said = [fresh === a.entries.length
      ? `준비금 보고서를 확인한 ${bold(a.entries.length + "종")} 모두 공표 주기 안의 최신 보고서입니다.`
      : `준비금 보고서를 확인한 ${bold(a.entries.length + "종")} 가운데 ${bold(fresh + "종")}이 공표 주기 안의 최신 보고서입니다.`];
    if (pending.length) said.push(`${pending.map((e) => bold(e.symbol)).join("·")}는 발행사가 새 보고서를 이미 공표해 표에 옮겨 적기만 남았습니다.`);
    if (stale.length) said.push(`${stale.map((e) => bold(e.symbol) + (attUnchecked(e) ? "(공표 여부 미확인)" : "")).join("·")}는 다음 보고서가 발행사의 평소 공표 일정보다 늦어지고 있습니다.`);
    if (big.length) said.push(`보고 이후 발행량이 8% 이상 달라진 종목은 ${big.map((e) => bold(e.symbol) + `(${signed(attDrift(e), 1, "%")})`).join("·")}입니다.`);
    if (gapped.length) said.push(`${gapped.map((e) => bold(e.symbol) + `(집계 차이 ${signed(e.basis_gap_pct, 1, "%")})`).join("·")}는 보고서 기준일에 이미 원천(DefiLlama) 발행량이 보고서와 달라, 드리프트를 원천의 기준일 값과 비교해 냈습니다.`);
    setLead("attest", said.join(" "));
    putSignals("attest", a.entries.filter((e) => e.days_since >= e.watch_days && !attPending(e)).map((e) => ({
      sev: e.days_since >= e.breach_days ? "breach" : "watch", tab: "attest", label: "어테스테이션",
      html: `${bold(e.symbol)} 준비금 보고서 ${e.overdue_days != null ? `예상일보다 ${bold(e.overdue_days + "일")} 늦음` : bold(e.days_since + "일") + " 경과"}${attUnchecked(e) ? " (공표 여부 미확인)" : ""} <span class="sig-dim">· ${esc(e.cadence || "월간")} 공표 · 기준일 ${esc(e.as_of_date)}${e.next_due_date ? " · 다음 보고서 예상 " + esc(e.next_due_date) : ""}</span>`,
    })));
  }

  // 준비금 구성 — 보고서의 준비자산 항목을 종류별로 쌓은 막대
  const RES_KIND = [
    ["cash", "현금·예금", true], ["tbill", "국채", true], ["repo", "국채 리포", true], ["fund", "국채 MMF·펀드", true],
    ["gold", "금", false], ["btc", "비트코인", false], ["equity", "주식", false], ["loan", "담보대출", false],
    ["other", "기타", false], ["settle", "결제 시차", false],
  ];
  function renderReserves(entries, toUsd) {
    const wrap = $("#att-res-wrap");
    if (!wrap) return;
    const have = entries.filter((e) => (e.reserves_breakdown || []).length)
      .sort((x, y) => (toUsd(y.reserves_total, y) || 0) - (toUsd(x.reserves_total, x) || 0));
    wrap.hidden = !have.length;
    if (!have.length) return;
    const pct = (v) => (v >= 10 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : v.toFixed(2)) + "%";
    const used = new Set();
    $("#att-res").innerHTML = have.map((e) => {
      const cur = e.reserves_currency === "EUR" ? "€" : "$";
      const pos = e.reserves_breakdown.filter((r) => r.amount > 0);
      const base = pos.reduce((t, r) => t + r.amount, 0);
      const liquid = pos.filter((r) => (RES_KIND.find((k) => k[0] === r.k) || [])[2]).reduce((t, r) => t + r.amount, 0);
      const segs = RES_KIND.map(([k, name]) => {
        const lines = e.reserves_breakdown.filter((r) => r.k === k);
        const sum = lines.filter((r) => r.amount > 0).reduce((t, r) => t + r.amount, 0);
        if (!lines.length) return "";
        used.add(k);
        const detail = lines.map((r) => `${r.label} ${cur}${usd(r.amount)}`).join(" · ");
        const won = wonOf(toUsd(lines.reduce((t, r) => t + r.amount, 0), e));
        const tip = `${e.symbol} ${name} ${sum > 0 ? pct(sum / base * 100) : ""} — ${detail}${won ? ` (약 ${won})` : ""}`;
        return sum > 0
          ? `<i class="res-seg res-${k}" style="width:${(sum / base * 100).toFixed(3)}%" title="${esc(tip)}"></i>` : "";
      }).join("");
      const lq = liquid / base * 100;
      return `<li class="res-row">
        <span class="res-sym"><b class="tsym">${esc(e.symbol)}</b><span class="att-sub">${esc(e.as_of_date)} · ${cur}${usd(e.reserves_total)}${wonOf(toUsd(e.reserves_total, e)) ? " · " + wonOf(toUsd(e.reserves_total, e)) : ""}</span></span>
        <span class="res-bar" role="img" aria-label="${esc(e.symbol)} 준비금 구성, 현금성 ${pct(lq)}">${segs}</span>
        <span class="res-liq t-${lq >= 99 ? "sound" : lq >= 90 ? "watch" : "breach"}" title="${esc(e.reserves_breakdown_basis || "")}">${pct(lq)}</span>
      </li>`;
    }).join("");
    $("#att-res-legend").innerHTML = RES_KIND.filter(([k]) => used.has(k))
      .map(([k, name, liq]) => `<span><i class="res-sw res-${k}"></i>${name}${liq ? "" : ""}</span>`).join("");
    // 구성을 옮기지 못한 종목도 줄은 남기고, 이유와 원문 링크를 붙인다.
    const missE = entries.filter((e) => !(e.reserves_breakdown || []).length);
    const safe = (u) => (/^https:\/\//i.test(u || "") ? u : "#");
    $("#att-res").insertAdjacentHTML("beforeend", missE.map((e) => `<li class="res-row res-miss">
        <span class="res-sym"><b class="tsym">${esc(e.symbol)}</b><span class="att-sub">${esc(e.as_of_date)}${e.reserves_total ? ` · $${usd(e.reserves_total)}${wonOf(e.reserves_total) ? " · " + wonOf(e.reserves_total) : ""}` : ""}</span></span>
        <span class="res-bar res-bar-empty"><span>구성 미입력 — ${esc(e.reserves_breakdown_basis || "원문을 아직 옮기지 못했습니다")}.</span></span>
        <a class="res-liq res-open" href="${esc(safe(e.source_url))}" target="_blank" rel="noopener noreferrer">원문 보기 ↗</a>
      </li>`).join(""));
    const miss = missE.map((e) => e.symbol);
    $("#att-res-note").textContent =
      "미국 GENIUS Act 는 결제용 스테이블코인의 준비자산을 현금·요구불예금, 만기 93일 이하 미 국채, 국채 담보 리포, 이런 자산에만 투자하는 MMF 등으로 제한합니다. "
      + "금·비트코인·주식·담보대출은 가격이 움직이거나 회수에 시간이 걸려 대량 상환 때 바로 현금으로 바꾸기 어렵습니다. "
      + "오른쪽 비율 색은 현금성 99% 이상 초록, 90% 이상 주황, 그 아래 빨강입니다(화면 표시용, 등급에는 쓰지 않음). "
      + "USDC·AUSD 는 운용 펀드(Circle Reserve Fund 등)가 들고 있는 자산까지 풀어서 셌습니다. 결제 시차 순액은 막대에서 뺐습니다."
      + (miss.length ? ` ${miss.join("·")} 는 아직 구성을 옮기지 못했습니다 — 줄 오른쪽 ‘원문 보기’로 발행사 보고서를 직접 확인하세요.` : "");
    tipify(wrap);
    renderLiquidity(entries);
  }

  // 상환 대응력 — 준비금을 현금화 속도로 나눈 단계별 비율(보고서상 발행량 대비)
  function renderLiquidity(entries) {
    const wrap = $("#att-liq-wrap");
    if (!wrap) return;
    const have = entries.filter((e) => e.liquidity).sort((x, y) => x.liquidity.t0_pct - y.liquidity.t0_pct);
    wrap.hidden = !have.length;
    if (!have.length) return;
    const pct = (v) => (v >= 10 ? v.toFixed(0) : v.toFixed(1)) + "%";
    const SC = [10, 25];
    $("#att-liq").innerHTML = have.map((e) => {
      const L = e.liquidity, cur = e.reserves_currency === "EUR" ? "€" : "$";
      const total = Math.max(100, L.pct.t0 + L.pct.t1 + L.pct.t2);
      const seg = (t, name) => L.pct[t] > 0
        ? `<i class="res-seg liq-${t}" style="width:${(L.pct[t] / total * 100).toFixed(3)}%" title="${esc(`${e.symbol} ${name} ${pct(L.pct[t])} (${cur}${usd(L.amount[t])})`)}"></i>` : "";
      const marks = SC.map((v) => `<span class="liq-mark" style="left:${(v / total * 100).toFixed(2)}%" title="${v}% 상환"></span>`).join("");
      const g = L.t0_pct >= 25 ? "sound" : L.t0_pct >= 10 ? "watch" : "breach";
      return `<li class="res-row">
        <span class="res-sym"><b class="tsym">${esc(e.symbol)}</b><span class="att-sub">${esc(e.as_of_date)} · 수일 내까지 ${pct(L.t01_pct)}</span></span>
        <span class="res-bar liq-bar" role="img" aria-label="${esc(e.symbol)} 즉시 현금화 가능 ${pct(L.t0_pct)}"><span class="liq-in">${seg("t0", "즉시")}${seg("t1", "수일 내")}${seg("t2", "현금화 불확실")}</span>${marks}</span>
        <span class="res-liq t-${g}" title="즉시(당일) 현금화 가능 자산 ÷ 보고서상 발행량">${pct(L.t0_pct)}</span>
      </li>`;
    }).join("");
    const low = have.filter((e) => e.liquidity.t0_pct < 10);
    const mid = have.filter((e) => e.liquidity.t0_pct >= 10 && e.liquidity.t0_pct < 25);
    setLead("liq", `보고서 기준 하루에 발행량의 10%가 상환 요청될 때 즉시 자산만으로 감당하지 못하는 종목은 `
      + (low.length ? low.map((e) => bold(e.symbol) + `(${pct(e.liquidity.t0_pct)})`).join("·") : bold("없음")) + "입니다"
      + (mid.length ? `. 25%까지는 ${mid.map((e) => bold(e.symbol)).join("·")}도 국채 매각이 필요합니다.` : "."));
    $("#att-liq-note").textContent = "오른쪽 숫자는 즉시(당일) 현금화 가능 자산 ÷ 보고서상 발행량입니다(25% 이상 초록, 10% 이상 주황, 그 아래 빨강 — 화면 표시용, 등급에는 쓰지 않음). "
      + "할인율(급매 시 가격 하락)을 적용하지 않은 단순 분류라 실제 대응력은 이보다 낮을 수 있고, 단기국채는 시장이 정상이면 하루 이틀 안에 팔 수 있어 '수일 내'에 두었습니다. "
      + "참고: 2023년 3월 Circle 은 준비금 약 400억 달러 중 33억 달러가 파산한 은행에 묶이자 USDC 가 일시 $0.87까지 떨어졌습니다 — 준비금 총액보다 '바로 쓸 수 있는 부분'이 방어선입니다.";
  }

  // ── 최근 30일 온체인 이체 건수 ─────────────────────────
  function renderOnchainTx(o) {
    if (!o || !(o.rows || []).length) return;
    $("#otx-sec").hidden = false;
    const CH = { Ethereum: "이더리움", Tron: "트론", Avalanche: "아발란체" };
    const cnt = (n) => n == null ? "—" : n >= 1e8 ? (n / 1e8).toFixed(1) + "억" : n >= 1e4 ? (n / 1e4).toFixed(n >= 1e6 ? 0 : 1) + "만" : n.toLocaleString();
    const spark = (d) => {
      if (!d || d.length < 2) return "";
      const v = d.map((x) => x[1]), mx = Math.max(...v) || 1, mn = Math.min(...v);
      const pts = v.map((y, i) => `${(i / (v.length - 1) * 100).toFixed(1)},${(22 - (y - mn) / ((mx - mn) || 1) * 20).toFixed(1)}`).join(" ");
      return `<svg class="otx-spark" viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden="true"><polyline points="${pts}"/></svg>`;
    };
    const shareCell = (r) => {
      if (r.chain_share_pct == null) {
        return r.chain_share_lt != null
          ? `<td class="num t-watch" title="${esc(`발행량 상위 6개 체인에 들지 않음 — ${r.chain_share_lt}% 미만`)}">&lt;${r.chain_share_lt}%</td>`
          : `<td class="num"><span class="sig-dim">—</span></td>`;
      }
      const low = r.chain_share_pct < 50;
      const tip = `발행량 중 ${CH[r.chain] || r.chain} 비중 ${r.chain_share_pct}%`
        + ((r.other_chains || []).length ? ` · 세지 못한 체인: ${r.other_chains.join(", ")}` : "");
      return `<td class="num${low ? " t-watch" : ""}" title="${esc(tip)}">${r.chain_share_pct >= 99.5 ? "≈100" : r.chain_share_pct.toFixed(r.chain_share_pct < 10 ? 1 : 0)}%</td>`;
    };
    $("#otx-tbl tbody").innerHTML = o.rows.map((r) => `<tr${r.complete === false ? ' class="otx-partial"' : ""}>
      <td><span class="tsym">${esc(r.symbol)}</span>${r.source && /Etherscan/.test(r.source)
        ? `<span class="otx-src" title="Coin Metrics 무료 범위 밖이라 Etherscan 로그를 직접 세었습니다(이더리움 몫만)">직접 집계</span>` : ""}${r.complete === false
        ? `<span class="otx-src t-watch" title="${esc(`처음 30일치를 채우는 중 — 지금은 ${r.days}일(${r.from}~${r.to})만 셌습니다`)}">${r.days}일만</span>` : ""}</td>
      <td>${esc(CH[r.chain] || r.chain)}</td>
      <td class="num" title="${r.tx_30d.toLocaleString()}건 (${esc(r.from)} ~ ${esc(r.to)})">${cnt(r.tx_30d)}건</td>
      <td class="num" title="${(r.tx_avg || 0).toLocaleString()}건">${cnt(r.tx_avg)}</td>
      <td class="num">${r.chg_pct == null ? "—" : chgTxt(r.chg_pct)}</td>
      <td class="num"${r.active_avg != null ? ` title="${r.active_avg.toLocaleString()}개"` : ""}>${r.active_avg == null ? "—" : cnt(r.active_avg)}</td>
      ${shareCell(r)}
      <td title="최소 ${Math.min(...r.daily.map((x) => x[1])).toLocaleString()} · 최대 ${Math.max(...r.daily.map((x) => x[1])).toLocaleString()}">${spark(r.daily)}</td>
    </tr>`).join("");
    tipify($("#otx-tbl"));
    const m = o.meta || {}, t = o.totals || {};
    const top = o.rows[0];
    const usdt = (t.by_symbol || {}).USDT, all = t.tx_30d;
    setLead("otx", `최근 ${m.window_days || 30}일 ${esc((m.chains_covered || []).map((c) => CH[c] || c).join("·"))}에서 스테이블코인 이체가 ${bold(cnt(all) + "건")} 기록됐습니다.`
      + (top ? ` 가장 많은 곳은 ${bold(esc(top.symbol) + " " + esc(CH[top.chain] || top.chain))}(${cnt(top.tx_30d)}건)` : "")
      + (usdt && all ? `이고, USDT 가 전체의 ${Math.round(usdt / all * 100)}%입니다.` : "입니다."));
    const lim = m.not_covered || [];
    const partial = o.rows.filter((r) => (r.chain_share_pct != null && r.chain_share_pct < 50) || r.chain_share_lt != null);
    const lw = $("#otx-limits");
    if (lw) {
      lw.hidden = !lim.length;
      $("#otx-limits-list").innerHTML = lim.map((x) => `<li><b class="tsym">${esc(x.symbol)}</b> — ${esc(x.missing)}</li>`).join("")
        + `<li>‘이 체인 비중’이 50% 미만인 줄(${partial.map((r) => esc(r.symbol) + " " + esc(CH[r.chain] || r.chain)).join("·") || "없음"})은 그 종목 이체의 일부만 보여 줍니다. 종목끼리 건수를 비교할 때 주의하세요.</li>`
        + `<li>USDS·USD1·USDG·RLUSD 는 Coin Metrics 무료 범위 밖이라 Etherscan 로그를 직접 세었습니다(‘직접 집계’ 표시). 활동 주소 수와 전 30일 대비는 없습니다.</li>`;
    }
    const bad = Object.entries(m.status || {}).filter(([, v]) => v !== "ok").map(([k, v]) => `${k}(${v})`);
    $("#otx-note").textContent = `출처: ${m.source || "Coin Metrics"}. ${m.note || ""} `
      + `범위 밖 체인: ${(m.chains_missing || []).join("·")} — 솔라나·BNB 등의 이체는 빠져 있어 전체 이체 건수보다 작습니다.`
      + (bad.length ? ` 이번 수집에서 받지 못한 항목: ${bad.join(", ")}.` : "");
  }

  // ── 오늘의 뉴스 요약 ─────────────────────
  // site/digest/news_digest.json — 매일 점검이 써서 PR 로 들어온다.
  function renderDigest(g) {
    if (!g || !Array.isArray(g.sections)) return;
    $("#digest-sec").hidden = false;
    $("#news-empty").hidden = true;
    const ageH = (Date.now() - new Date(g.written_at).getTime()) / 3600000;
    $("#digest-headline").textContent = g.headline || "";
    $("#digest-meta").innerHTML = `${esc(fmtTime(g.written_at))} 작성 · 대상 ${esc(fmtTime(g.window.from))} ~ ${esc(fmtTime(g.window.to))} · ${esc(g.author || "")}`
      + (ageH > 36 ? ` <span class="stamp-age is-stale">${Math.floor(ageH / 24)}일 전 요약 — 최신 요약 아님</span>` : "");
    const safeUrl = (u) => (/^https?:\/\//i.test(u || "") ? u : "#");
    $("#digest-body").innerHTML = g.sections.map((sct) => `<div class="dg-sec">
      <h3>${esc(sct.label || sct.category)}</h3>
      ${(sct.items || []).length ? `<ul class="dg-list">${sct.items.map((it) => `<li class="dg-i">
        <p class="dg-t">${esc(it.title)}${it.confidence ? ` <span class="dg-conf${/미확인/.test(it.confidence) ? " is-weak" : ""}">${esc(it.confidence)}</span>` : ""}</p>
        <p class="dg-s">${esc(it.summary)}</p>
        ${it.why ? `<p class="dg-w"><b>감독 관점</b> ${esc(it.why)}</p>` : ""}
        <p class="dg-src">${(it.sources || []).map((x) => `<a href="${esc(safeUrl(x.url))}" target="_blank" rel="noopener noreferrer">${esc(x.name)}</a>`).join(" · ")}</p>
      </li>`).join("")}</ul>` : `<p class="dg-none">${esc(sct.empty_note || "해당 항목 없음")}</p>`}
    </div>`).join("")
      + (g.dashboard_link ? `<p class="dg-link"><b>대시보드 지표와의 연결</b> ${esc(g.dashboard_link)}</p>` : "");
    $("#digest-caveat").textContent = g.caveats || "";
  }

  // ── 최근 24시간 뉴스 ─────────────────────────────────────
  // 제목·출처·시각·링크만 보여 준다(본문·요약은 수집하지 않는다).
  function renderNews(n) {
    if (!n || !n.items) return;
    const sec = $("#news-sec");
    sec.hidden = false;
    $("#news-empty").hidden = true;
    const cats = (n.meta && n.meta.categories) || {};
    const items = n.items;
    const ago = (iso) => {
      const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
      return m < 60 ? `${m}분 전` : `${Math.floor(m / 60)}시간 전`;
    };
    const safeUrl = (u) => (/^https?:\/\//i.test(u || "") ? u : "#");
    let cur = "all";
    const draw = () => {
      const rows = cur === "all" ? items : items.filter((i) => i.category === cur);
      $("#news-count").textContent = `${rows.length}건`;
      $("#news-list").innerHTML = rows.length ? rows.map((i) => `<li class="news-i">
        <a class="news-t" href="${esc(safeUrl(i.link))}" target="_blank" rel="noopener noreferrer">${esc(i.title)}</a>
        <span class="news-m"><span class="news-cat">${esc(cats[i.category] || i.category || "")}</span>
          <span>${esc(i.source || "")}</span>
          <time datetime="${esc(i.published)}" title="${esc(fmtTime(i.published))}">${esc(ago(i.published))}</time></span>
      </li>`).join("") : `<li class="news-none">이 분류에는 최근 ${n.meta.window_hours || 24}시간 동안 항목이 없습니다.</li>`;
    };
    const chips = [["all", "전체", items.length], ...Object.keys(cats).map((k) => [k, cats[k], (n.counts || {})[k] || 0])];
    const box = $("#news-chips");
    box.innerHTML = chips.map(([k, label, c]) =>
      `<button type="button" class="chip" data-nc="${esc(k)}" aria-pressed="${k === "all"}">${esc(label)} ${c}</button>`).join("");
    box.addEventListener("click", (e) => {
      const b = e.target.closest("[data-nc]");
      if (!b) return;
      cur = b.dataset.nc;
      box.querySelectorAll("[data-nc]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
      draw();
    });
    draw();
    const c = n.counts || {};
    const regN = (c.reg_kr || 0) + (c.reg_global || 0);
    setLead("news", items.length
      ? `최근 ${n.meta.window_hours || 24}시간 관련 항목 ${bold(items.length + "건")} — 국내외 당국 발표 ${bold(regN + "건")}, 보도 ${bold((items.length - regN) + "건")}.`
      : "");
    const feeds = (n.meta && n.meta.feeds) || [];
    // 실패가 이어진 피드는 언제부터인지 함께 적는다(일시 오류와 장기 차단을 구분)
    const bad = feeds.filter((f) => !f.ok).map((f) => f.name
      + (f.failing_since === null ? " 이전 회차부터 계속"
        : f.failing_since && f.failing_since < n.meta.generated_at ? ` ${fmtTime(f.failing_since).replace(/^\d{4}\./, "").replace(" KST", "")}부터` : ""));
    $("#news-basis").textContent = `수집 ${fmtTime(n.meta.generated_at)} · 피드 ${feeds.length - bad.length}/${feeds.length}곳 응답`
      + (bad.length ? ` (응답 없음: ${bad.join(", ")})` : "")
      + " · 피드 목록은 etl/news_feeds.json";
  }

  // ── 김치프리미엄 실시간 표시 ──────────────────────────────
  // 실제 테스트 결과 Upbit·Binance는 브라우저의 직접 호출(CORS)을 막는다.
  // 그래서 "브라우저가 API를 직접 두드리는" 방식은 작동하지 않는다. 대신
  // etl/live_loop.py 를 로컬(또는 서버)에서 계속 돌려 data/premium.json 을
  // 60초마다 다시 쓰게 하고, 브라우저는 같은 출처(same-origin)인 그 JSON을
  // 60초마다 재요청한다. CORS 문제 자체가 없고, live_loop.py 가 꺼져 있으면
  // 자동으로 "정적" 표시로 돌아간다.
  const LIVE_FRESH_SEC = 90; // live_loop.py 주기(60초)보다 여유를 둔 판정 기준

  async function liveTick() {
    try {
      const r = await fetch("data/premium.json", { cache: "no-cache" });
      if (!r.ok) throw new Error("premium.json " + r.status);
      const p = await r.json();
      renderPremium(p, null); // 수치만 갱신. 시계열 차트는 다시 그리지 않는다.

      const ageSec = (Date.now() - new Date(p.meta.generated_at).getTime()) / 1000;
      const isLive = ageSec < LIVE_FRESH_SEC;
      $("#pm-live-dot")?.classList.toggle("live-on", isLive);
      $("#pm-updated").textContent = isLive
        ? "실시간 갱신 중 · " + new Date().toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
        : `정적 값 · 기준시각 ${fmtTime(p.meta.generated_at)} (live_loop.py 미실행)`;
    } catch (e) {
      console.info("프리미엄 재조회 실패:", e.message || e);
    }
  }

  // ── 탭 전환 ─────────────────────────────────────────────
  function initTabs() {
    // hidden 이 붙은 탭(예: 2026-12-04 숨긴 뉴스 탭)은 전환·주소(#news)·화살표 이동 대상에서 뺀다.
    const tabs = Array.from(document.querySelectorAll(".tab-btn")).filter((t) => !t.hidden);
    if (!tabs.length) return;
    const panels = tabs.map((t) => document.getElementById(t.getAttribute("aria-controls")));

    const bar = document.querySelector(".tabbar");
    const scroller = document.querySelector(".tabbar-scroll");

    // 가로로 더 있는 탭이 있으면 그쪽 가장자리를 흐리게 해 스크롤 가능함을 알린다.
    const paintFade = () => {
      if (!scroller) return;
      const max = scroller.scrollWidth - scroller.clientWidth;
      scroller.classList.toggle("fade-l", scroller.scrollLeft > 2);
      scroller.classList.toggle("fade-r", scroller.scrollLeft < max - 2);
    };
    if (scroller) {
      scroller.addEventListener("scroll", paintFade, { passive: true });
      addEventListener("resize", paintFade);
    }

    // user: 사람이 누른 전환인지(주소창 갱신·스크롤 보정은 그때만 한다)
    const activate = (i, focus, user) => {
      tabs.forEach((t, j) => {
        const on = j === i;
        t.setAttribute("aria-selected", String(on));
        t.tabIndex = on ? 0 : -1;
        if (panels[j]) panels[j].hidden = !on;
      });
      if (focus) tabs[i].focus({ preventScroll: true });
      // 고른 탭이 탭바 밖으로 잘려 있으면 보이게 민다(좁은 화면).
      if (scroller) {
        const t = tabs[i], sl = scroller.scrollLeft, w = scroller.clientWidth;
        if (t.offsetLeft < sl + 16 || t.offsetLeft + t.offsetWidth > sl + w - 16) {
          scroller.scrollTo({ left: t.offsetLeft - (w - t.offsetWidth) / 2, behavior: user ? "smooth" : "auto" });
        }
      }
      if (!user) return;
      // 주소에 탭을 남겨 링크로 공유·새로고침해도 같은 탭이 열리게 한다.
      try { history.replaceState(null, "", "#" + tabs[i].id.replace(/^tab-/, "")); } catch (e) {}
      // 긴 탭을 한참 내려 읽다 다른 탭을 누르면 새 탭의 중간(또는 바닥)부터
      // 보이게 된다. 탭바가 위에 붙어 있는 상태라면 새 탭의 첫머리로 올린다.
      // (sticky 요소의 offsetTop 은 붙어 있는 위치를 돌려줄 수 있어서, 탭바 바로
      // 앞 요소의 끝을 탭바의 원래 자리로 쓴다.)
      if (bar && bar.getBoundingClientRect().top <= 0.5) {
        const prev = bar.previousElementSibling;
        if (prev) {
          const home = prev.getBoundingClientRect().bottom + window.scrollY;
          if (window.scrollY > home) window.scrollTo({ top: home, behavior: "auto" });
        }
      }
    };

    // 주소의 #premium 같은 꼬리로 첫 탭을 고른다.
    const fromHash = () => {
      const h = decodeURIComponent((location.hash || "").slice(1));
      const i = tabs.findIndex((t) => t.id === "tab-" + h);
      return i;
    };
    const first = fromHash();
    if (first > 0) activate(first, false, false);
    addEventListener("hashchange", () => {
      const i = fromHash();
      if (i >= 0) activate(i, false, false);
    });
    requestAnimationFrame(paintFade);

    tabs.forEach((t, i) => {
      t.addEventListener("click", () => activate(i, false, true));
      t.addEventListener("keydown", (e) => {
        const n = tabs.length;
        if (e.key === "ArrowRight") { e.preventDefault(); activate((i + 1) % n, true, true); }
        else if (e.key === "ArrowLeft") { e.preventDefault(); activate((i - 1 + n) % n, true, true); }
        else if (e.key === "Home") { e.preventDefault(); activate(0, true, true); }
        else if (e.key === "End") { e.preventDefault(); activate(n - 1, true, true); }
      });
    });
  }

  // ── 국내 거래소 거래지원 ───────────────────────────────
  // data/listings.json(etl/fetch_listings.py)이 있을 때만 '국내' 열·칩·절이 채워진다.
  // 거래소 티커와 DefiLlama 심볼을 대문자로 맞춰 대조한다.
  let LISTINGS = null;
  const EX_NAME = {};
  // 종목 행 → 거래지원 목록 키. 수집기가 준 kr_key 를 쓴다 — 기호가 같은 다른 종목(예: Tempo 체인 ARQ USDs ≠
  // Sky USDS)은 null 이라 국내 표시를 물려받지 않는다(2026-12-04). kr_key 가 없는 옛 파일·감시목록 행은 기호.
  const krKey = (a) => (a && Object.prototype.hasOwnProperty.call(a, "kr_key") ? a.kr_key : a && a.symbol);
  const krOf = (sym) => (sym && LISTINGS && LISTINGS.assets && LISTINGS.assets[String(sym).toUpperCase()]) || null;
  const krCount = (sym) => (LISTINGS ? (krOf(sym) ? krOf(sym).count : 0) : null);
  const mkTxt = (m) => m.join("·");
  function krText(sym) {
    const k = krOf(sym);
    if (!k) return LISTINGS ? "없음(국내 원화마켓 5곳 기준)" : "";
    return Object.entries(k.exchanges).map(([id, v]) =>
      `${EX_NAME[id] || id} ${mkTxt(v.markets)}${v.warning ? "(유의)" : ""}${v.stale ? "*" : ""}`).join(" · ");
  }
  // 거래소 아이콘 한 칸: 공식 아이콘 사본(있으면) 위에, 없거나 못 읽으면 머리글자 배지.
  // 오른쪽 위 작은 글자 = 마켓(원=KRW, B=BTC, T=USDT).
  const MK_SHORT = { KRW: "원", BTC: "B", USDT: "T" };
  const MK_KO = { KRW: "원화", BTC: "BTC", USDT: "USDT" };
  const EV_KO = { listed: "시작", delisted: "종료", warning: "유의 지정", warning_lifted: "유의 해제" };
  const EX = {}; // id → 거래소 메타(이름·아이콘·머리글자·색)
  function exBadge(e, v, cls = "") {
    const mk = v ? v.markets.map((m) => MK_SHORT[m] || m[0]).join("") : "";
    const halt = v && (v.halted || (v.stale && e.service_halt));
    const tip = v ? `${e.name} · ${v.markets.map((m) => MK_KO[m] || m).join("·")} 마켓${v.warning ? " · 투자유의" : ""}${
      halt ? ` · 거래 중단 중(${haltSince(e)}~, 중단 전 목록)` : v.stale ? " · 이번 수집 실패, 직전 값" : ""}${desigTxt(v.designation)}` : e.name;
    return `<span class="ex${v && v.warning ? " ex--warn" : ""}${v && v.stale ? " ex--stale" : ""}${halt ? " ex--halt" : ""}${cls}" title="${esc(tip)}" role="listitem" aria-label="${esc(tip)}">
      <span class="ex-mono" style="--exc:${esc(e.color || "#475569")}" aria-hidden="true">${esc(e.short || e.name[0])}</span>${
      e.icon ? `<img class="ex-img" src="${esc(e.icon)}" alt="" width="22" height="22" loading="lazy" decoding="async">` : ""}${
      mk ? `<i class="ex-mk" aria-hidden="true">${esc(mk)}</i>` : ""}</span>`;
  }
  // 거래소 공지로 확인한 유의종목 지정(etl/kr_exchanges.json designations) — 말풍선 설명.
  function desigTxt(d) {
    if (!d) return "";
    return `\n${d.kind || "유의종목"} 지정 ${String(d.since || "").slice(0, 10)}${d.deposit_halted ? " · 입금 중단" : ""}`
      + (d.review_until ? ` · 검토 ~${d.review_until.slice(5)}${d.review_note ? `(${d.review_note})` : ""}` : "")
      + (d.reason ? `\n사유: ${d.reason}` : "")
      + (d.source ? `\n출처: ${d.source}${d.basis ? ` — ${d.basis}` : ""}` : "");
  }
  // 거래소가 매매를 멈춘 경우(etl/kr_exchanges.json service_halt, 출처 있음) 시작일 'MM-DD'.
  const haltSince = (e) => (e && e.service_halt && e.service_halt.since ? e.service_halt.since.slice(5, 10) : "");
  function krLogos(sym) {
    if (!LISTINGS) return "";
    const k = krOf(sym);
    if (!k) return `<span class="kr-0" aria-label="국내 거래지원 없음">—</span>`;
    // 거래소 순서를 고정해(빈 자리 유지) 행끼리 같은 거래소가 세로로 맞도록 한다.
    const ids = Object.keys(EX);
    return `<span class="exl" role="list">${ids.map((id) => k.exchanges[id]
      ? exBadge(EX[id], k.exchanges[id]) : '<span class="ex ex--empty" aria-hidden="true"></span>').join("")}</span>`
      + krShareSub(sym);
  }
  // 국내 거래 비중(24시간) — 국내 5개 거래소 원화마켓 거래대금 ÷ 전 세계 거래대금(CoinGecko)
  let KRW_SHARE = null;
  function krShareSub(sym) {
    const a = KRW_SHARE && KRW_SHARE.assets && KRW_SHARE.assets[String(sym || "").toUpperCase()];
    if (!a) return "";
    if (!a.krw_24h) {
      return `<span class="kr-share" tabindex="0" data-tip="${esc("국내 원화마켓에 상장돼 있지만 최근 24시간 거래가 없었습니다(거래소 24시간 시세의 거래대금 0).")}">24h 거래 없음</span>`;
    }
    const pctTxt = a.share_pct == null ? "비중 —" : a.share_pct >= 10 ? a.share_pct.toFixed(0) + "%"
      : a.share_pct >= 0.1 ? a.share_pct.toFixed(1) + "%" : a.share_pct > 0 ? "<0.1%" : "0%";
    // 시세를 못 받은 거래소(거래 중단 거래소 제외) — 합계가 실제보다 작다는 표시(2026-11-23 추가)
    const miss = (a.missing || []).map((ex) => EX_NAME[ex] || ex).join("·");
    const by = Object.entries(a.by || {}).sort((x, y) => y[1] - x[1])
      .map(([ex, v]) => `${EX_NAME[ex] || ex} ${krwWon(v)}`).join(" · ");
    // 원화 가격이 같은 회차 USDT 원화 가격(해외 가격 보정)에서 벗어난 정도 — 그 종목만의 국내 가격 이탈(2026-11-25 추가)
    const rel = a.rel_usdt_pct, rg = a.rel_grade;
    const relTxt = rel != null && (rg === "watch" || rg === "breach")
      ? ` · <b class="t-${rg}">원화 가격 USDT 대비 ${rel > 0 ? "+" : ""}${Math.abs(rel) >= 100 ? rel.toFixed(0) : rel.toFixed(1)}%</b>` : "";
    const tip = `국내 원화마켓 24시간 거래대금 ${krwWon(a.krw_24h)}`
      + (a.usd_24h != null ? ` (약 $${usd(a.usd_24h)}${a.usd_basis === "qty" ? " — 거래 수량 × 해외 가격" : " — 원화 ÷ 기준환율"})` : "")
      + (a.usd_basis === "qty" && a.usd_24h_fx != null && a.usd_24h && a.usd_24h_fx > a.usd_24h * 1.2
        ? `\n원화 ÷ 기준환율로 바꾸면 $${usd(a.usd_24h_fx)} — 국내 가격이 해외보다 높아 부풀려진 값이라 쓰지 않습니다.` : "")
      + (a.price_krw != null ? `\n원화 가격 ${a.price_krw.toLocaleString("ko-KR")}원(${EX_NAME[a.price_ex] || a.price_ex}, 거래대금 가장 큰 곳)`
        + (rel != null ? ` · USDT 원화 가격 대비 ${rel > 0 ? "+" : ""}${rel}%` : "") : "")
      + `\n전 세계 24시간 거래대금 ${a.global_usd_24h != null ? "$" + usd(a.global_usd_24h) + " (CoinGecko)" : "— (CoinGecko 값 없음)"}`
      + (a.share_pct != null ? `\n국내 비중 ${a.share_pct}%` : "")
      + (by ? `\n거래소별: ${by}` : "")
      + (miss ? `\n이번 회차에 ${miss} 시세를 받지 못해 합계에서 빠졌습니다. 실제 국내 거래대금·비중은 이보다 큽니다.` : "")
      + "\n전 세계 값은 이 종목이 들어간 모든 거래쌍 합계라, 결제 통화로 많이 쓰이는 USDT·USDC 는 비중이 작게 나옵니다. 보유량이 아니라 거래 회전량입니다.";
    return `<span class="kr-share" tabindex="0" data-tip="${esc(tip)}">24h ${krwWon(a.krw_24h)} · ${pctTxt}${miss ? " (일부 거래소 빠짐)" : ""}${relTxt}</span>`;
  }
  // 국내 원화 가격 이탈 신호: USDT 대비 괴리가 관측선(etl/thresholds.json premium.relative_*)을 넘은 종목
  function krPriceSignals() {
    if (!KRW_SHARE || !KRW_SHARE.assets) return;
    const thr = KRW_SHARE.rel_thresholds_pct || {};
    const warned = (sym) => { const k = krOf(sym); return !!(k && Object.values(k.exchanges).some((v) => v.warning)); };
    const hit = Object.entries(KRW_SHARE.assets)
      .filter(([sym, a]) => (a.rel_grade === "watch" || a.rel_grade === "breach") && !warned(sym))  // 유의종목은 위 신호에 합침
      .sort((x, y) => Math.abs(y[1].rel_usdt_pct) - Math.abs(x[1].rel_usdt_pct));
    const sig = hit.slice(0, 2).map(([sym, a]) => ({
      sev: a.rel_grade, tab: "issuance", target: "h-table", label: "국내 원화 가격 이탈",
      html: `${esc(sym)} 국내 원화 가격이 USDT 대비 ${bold((a.rel_usdt_pct > 0 ? "+" : "") + a.rel_usdt_pct.toFixed(Math.abs(a.rel_usdt_pct) >= 100 ? 0 : 1) + "%")}`
        + ` — ${esc(EX_NAME[a.price_ex] || a.price_ex || "")} ${a.price_krw != null ? esc(a.price_krw.toLocaleString("ko-KR")) + "원" : ""}`
        + ` <span class="sig-dim">· 관측선 ${thr.watch ?? "-"}%/${thr.breach ?? "-"}%</span>` }));
    putSignals("krprice", sig);
  }
  // 아이콘 사본을 못 읽으면 머리글자 배지가 드러나게 이미지만 숨긴다(error 는 버블링하지 않아 캡처로 받는다).
  document.addEventListener("error", (ev) => {
    const t = ev.target;
    if (t && t.classList && t.classList.contains("ex-img")) t.remove();
  }, true);

  // ── 국내 거래소 입출금·출금 수수료 ────────────────────────
  // data/wallet.json(etl/fetch_wallet.py). 코인원·빗썸·디지털엑스 공개 API, 업비트·고팍스는 미수집.
  // 막힌 사실과 처음 확인한 시각만 적는다(사유·적법성 판단 없음). 처음 한 달은 상단 신호를 띄우지 않는다.
  const WL_SIDE = { deposit: "입금", withdraw: "출금" };
  // 'MM-DD HH:mm'(한국시간)
  const wlTime = (iso) => {
    const d = new Date(iso);
    return isNaN(d) ? "—" : d.toLocaleString("sv-SE", { timeZone: "Asia/Seoul", hour12: false }).slice(5, 16);
  };
  const wlNum = (n) => (n == null ? "—" : n >= 100 ? Math.round(n).toLocaleString("ko-KR")
    : String(+n.toFixed(n >= 1 ? 2 : 4)));
  const wlHours = (h) => (h == null ? "" : h < 1 ? "1시간 안" : h < 48 ? `${Math.round(h)}시간` : `${Math.round(h / 24)}일`);
  function wlSince(iso, basis, now) {
    if (!iso) return "";
    if (basis === "first_seen") return `첫 수집(${wlTime(iso)}) 때 이미 막혀 있음 · 시작 시각 모름`;
    const h = (new Date(now) - new Date(iso)) / 3600000;
    return `${wlTime(iso)}부터${isFinite(h) && h >= 1 ? ` · ${wlHours(h)}째` : ""}`;
  }
  function wlDot(side, st, part) {
    const cls = st === "closed" ? "is-closed" : part ? "is-part" : st === "open" ? "is-open" : "is-unk";
    const ko = st === "closed" ? "막힘" : part ? "일부 네트워크 막힘" : st === "open" ? "가능" : "알 수 없음";
    return `<i class="wl-d ${cls}" aria-label="${WL_SIDE[side]} ${ko}">${side === "deposit" ? "입" : "출"}</i>`;
  }
  function renderWallet(W) {
    const sec = $("#wl-sec");
    if (!sec || !W || !W.assets) return;
    const meta = W.meta || {};
    const exs = meta.exchanges || [];
    const exName = (id) => (exs.find((e) => e.id === id) || {}).name || EX_NAME[id] || id;
    const now = meta.generated_at;
    const syms = Object.keys(W.assets);
    const listed = (sym, id) => !!(LISTINGS && LISTINGS.assets && LISTINGS.assets[sym]
      && LISTINGS.assets[sym].exchanges[id]);
    const visible = syms;
    if (!visible.length) return;

    // 지금 막힌 곳
    const halts = W.halts || [];
    $("#wl-halts-n").textContent = halts.length ? `${halts.length}건` : "없음";
    $("#wl-halts").innerHTML = halts.length ? halts.map((h) => `<li class="wl-h">
        <span class="wl-h-k">${WL_SIDE[h.side]} 막힘</span>
        <span class="wl-h-t"><b>${esc(exName(h.exchange))} ${esc(h.symbol)}</b>${h.net ? ` <span class="wl-net">${esc(h.net)} 네트워크</span>` : ""}${
          (h.open_nets || []).length ? ` <span class="wl-net">(${esc(h.open_nets.join("·"))} 네트워크는 열림)</span>` : ""}</span>
        <span class="wl-h-d">${esc(wlSince(h.since, h.since_basis, now))}</span></li>`).join("")
      : `<li class="wl-h wl-h--none">수집한 거래소에서 지금 막힌 입출금은 없습니다.</li>`;

    // 표: 행 = 종목, 열 = 수집하는 거래소(국내 5곳 순서). 미수집 거래소(업비트·고팍스)는 빈 열 대신 표 위 한 줄로.
    const cols = exs.filter((e) => e.status !== "not_collected");
    const ncTxt = exs.filter((e) => e.status === "not_collected")
      .map((e) => `${e.name}(${e.id === "upbit" ? "인증키가 필요해" : "공개 API 응답 거부로"} 미수집)`).join(" · ");
    $("#wl-nc").textContent = ncTxt ? `표에 없는 곳: ${ncTxt}` : "";
    $("#wl-nc").hidden = !ncTxt;
    $("#wl-head").innerHTML = `<tr><th scope="col">종목</th>${cols.map((e) => {
      const sub = e.status === "not_collected" ? "미수집" : e.status === "fail" ? "이번 수집 실패" : e.has_fee ? "상태·수수료" : "상태만";
      const halt = e.service_halt ? ` · 거래 중단(${esc(String(e.service_halt.since || "").slice(5, 10))}~)` : "";
      const tip = e.status === "not_collected" ? e.note : e.status === "fail" ? `이번 회차 실패(${e.error || ""}) — 직전 값 ${e.fetched_at ? fmtTime(e.fetched_at) : ""}`
        : e.has_fee ? "입출금 상태와 출금 수수료·최소 출금량을 공개합니다." : "입출금 상태만 공개합니다(수수료는 공개 API 에 없음).";
      return `<th scope="col" class="wl-th${e.status !== "ok" ? " is-off" : ""}"><span class="wl-th-in" data-tip="${esc(tip)}" tabindex="0">${
        EX[e.id] ? exBadge(EX[e.id], null) : ""}<span><b>${esc(e.name)}</b><small>${esc(sub)}${halt}</small></span></span></th>`;
    }).join("")}</tr>`;

    $("#wl-body").innerHTML = visible.map((sym) => {
      const by = W.assets[sym] || {};
      const cells = cols.map((e) => {
        const r = by[e.id];
        if (!r) {
          if (e.status === "not_collected" && listed(sym, e.id)) return `<td class="wl-c wl-c--na"><span class="wl-na">미수집</span></td>`;
          return `<td class="wl-c wl-c--none" aria-label="거래지원 없음 또는 자료 없음"><span class="wl-none">·</span></td>`;
        }
        const nets = r.networks || [];
        const part = (side) => r[side] === "open" && nets.some((n) => n[side] === "closed");
        const netTxt = nets.map((n) => `${n.net}: 입금 ${n.deposit === "open" ? "가능" : n.deposit === "closed" ? "막힘" : "?"}, 출금 ${
          n.withdraw === "open" ? "가능" : n.withdraw === "closed" ? "막힘" : "?"}${n.fee != null ? `, 수수료 ${wlNum(n.fee)}` : ""}${n.min != null ? `, 최소 ${wlNum(n.min)}` : ""}`).join("\n");
        const sinceTxt = ["deposit", "withdraw"].filter((s) => r[s] === "closed")
          .map((s) => `${WL_SIDE[s]} 막힘: ${wlSince(r[`${s}_since`], r[`${s}_since_basis`], now)}`).join("\n");
        const tip = `${e.name} ${sym}`
          + ["deposit", "withdraw"].map((s) => `${s === "deposit" ? "\n" : " · "}${WL_SIDE[s]} ${r[s] === "open" ? (part(s) ? "가능(일부 네트워크 막힘)" : "가능")
            : r[s] === "closed" ? "막힘" : `알 수 없음(${(r.raw && r.raw[s]) || "값 없음"})`}`).join("")
          + (sinceTxt ? `\n${sinceTxt}` : "")
          + (r.fee != null ? `\n출금 수수료 ${wlNum(r.fee)} ${sym}${r.fee_net ? `(${r.fee_net})` : ""}${r.fee_krw != null ? ` ≈ ${r.fee_krw.toLocaleString("ko-KR")}원` : ""}` : "\n출금 수수료: 공개 자료 없음")
          + (r.min != null ? ` · 최소 출금 ${wlNum(r.min)}` : "")
          + (netTxt ? `\n네트워크별\n${netTxt}` : "")
          + (r.stale ? `\n이번 회차 수집 실패 — 직전 값` : "");
        const fee = r.fee != null ? `<span class="wl-fee"><b>${esc(wlNum(r.fee))}</b>${r.fee_net && nets.length > 1 ? `<small>${esc(r.fee_net)}</small>` : ""}${
          r.fee_krw != null ? ` <span class="wl-krw">≈${esc(r.fee_krw.toLocaleString("ko-KR"))}원</span>` : ""}</span>${
          r.min != null ? `<span class="wl-min">최소 ${esc(wlNum(r.min))}</span>` : ""}` : "";
        const bad = r.deposit === "closed" || r.withdraw === "closed";
        return `<td class="wl-c${bad ? " is-bad" : ""}${r.stale ? " is-stale" : ""}"><span class="wl-cell" tabindex="0" data-tip="${esc(tip)}">
          <span class="wl-st">${wlDot("deposit", r.deposit, part("deposit"))}${wlDot("withdraw", r.withdraw, part("withdraw"))}</span>${fee}</span></td>`;
      }).join("");
      return `<tr><th scope="row" class="tsym">${esc(sym)}</th>${cells}</tr>`;
    }).join("");

    // 최근 변화(수집이 확인한 시각 기준)
    const ev = (W.events || []).slice(0, 12);
    $("#wl-events-wrap").hidden = !ev.length;
    $("#wl-events").innerHTML = ev.map((x) => `<li class="kr-ev wl-ev--${x.to}">
      <span class="kr-ev-d">${esc(wlTime(x.t))}</span>
      <span class="kr-ev-k">${x.to === "closed" ? "막힘" : "풀림"}</span>
      <span>${esc(exName(x.exchange))} ${esc(x.symbol)}${x.net ? ` ${esc(x.net)} 네트워크` : ""} ${WL_SIDE[x.side]}${
        x.to === "open" && x.closed_hours != null ? ` <span class="sig-dim">(${x.closed_since_basis === "first_seen" ? "최소 " : ""}${esc(wlHours(x.closed_hours))} 만)</span>` : ""}</span></li>`).join("");

    // 핵심 문장: 막힌 곳 수, USDT·USDC 출금, 수집한 곳 중 USDT 출금 수수료 최저
    const coinHalts = halts.filter((h) => !h.net);
    const major = coinHalts.filter((h) => h.symbol === "USDT" || h.symbol === "USDC");
    const usdtFees = Object.entries(W.assets.USDT || {}).filter(([, r]) => r.fee != null && r.withdraw === "open")
      .sort((a, b) => (a[1].fee_krw ?? a[1].fee) - (b[1].fee_krw ?? b[1].fee));
    const lo = usdtFees[0], hi = usdtFees[usdtFees.length - 1];
    const netOnly = halts.length - coinHalts.length;
    const nOk = exs.filter((e) => e.status === "ok").length;
    setLead("wl",
      (coinHalts.length
        ? `수집한 ${bold(nOk + "곳")}에서 지금 입금이나 출금이 막힌 곳은 ${bold(coinHalts.length + "건")}입니다.`
          + (netOnly ? ` 일부 네트워크만 막힌 곳도 ${netOnly}건 있습니다.` : "")
        : netOnly ? `수집한 ${bold(nOk + "곳")}에서 종목 전체가 막힌 곳은 없고, 일부 네트워크만 막힌 곳이 ${bold(netOnly + "건")}입니다.`
          : `수집한 ${bold(nOk + "곳")}에서 지금 막힌 입출금은 없습니다.`)
      + (major.length ? ` USDT·USDC 가운데 ${major.map((h) => bold(`${exName(h.exchange)} ${h.symbol} ${WL_SIDE[h.side]}`)).join(", ")}이 막혀 있습니다.`
        : coinHalts.length ? " USDT·USDC 는 종목 전체가 막힌 곳이 없습니다." : "")
      + (lo && hi && lo !== hi ? ` USDT 출금 수수료는 ${esc(exName(lo[0]))} ${bold(wlNum(lo[1].fee) + " USDT")}${lo[1].fee_net && (lo[1].networks || []).length > 1 ? `(${esc(lo[1].fee_net)})` : ""}부터 ${
        esc(exName(hi[0]))} ${bold(wlNum(hi[1].fee) + " USDT")}${hi[1].fee_net && (hi[1].networks || []).length > 1 ? `(${esc(hi[1].fee_net)})` : ""}까지입니다.` : ""));

    const ok = exs.filter((e) => e.status === "ok").map((e) => e.name);
    const fail = exs.filter((e) => e.status === "fail").map((e) => e.name);
    const nc = exs.filter((e) => e.status === "not_collected");
    $("#wl-basis").textContent =
      `출처: ${ok.concat(fail).join("·")} 공개 API · 기준 ${fmtTime(now)}`
      + (fail.length ? ` · 이번 수집 실패: ${fail.join("·")} — 직전 값 흐리게 표시` : "")
      + nc.map((e) => ` · ${e.name}: ${e.note}`).join("")
      + `. 막힌 시각은 이 수집이 처음 확인한 때라 실제보다 늦을 수 있습니다(수집 간격 ${meta.interval_hours || 2}시간, 예약이 밀리면 더 깁니다). `
      + `‘첫 수집 때 이미 막혀 있음’은 이 표의 첫 수집(${meta.started_at ? fmtTime(meta.started_at) : "—"}) 때 이미 막혀 있던 곳으로, 언제부터인지 모릅니다. `
      + `원화 환산: ${meta.krw_basis || "—"}(달러가 아닌 종목은 환산하지 않음). 빗썸은 수수료를 공개 API 로 내지 않아 상태만 적습니다. `
      + (meta.record_only_until ? `${meta.record_only_until}까지는 평소 중단 빈도를 보려고 기록만 하며, 맨 위 ‘오늘의 주요 신호’에는 올리지 않습니다.` : "");
    sec.hidden = false;
  }

  function renderListings(L, snap) {
    LISTINGS = L;
    const exs = (L.meta && L.meta.exchanges) || [];
    exs.forEach((e) => { EX_NAME[e.id] = e.name; EX[e.id] = e; });
    const sec = $("#kr-sec");
    const syms = Object.keys(L.assets || {});
    // 표·감시목록·칩을 다시 그려 '국내 거래소' 열을 채운다.
    const chip = document.querySelector('.tbl-tools .chip[data-f="kr"]');
    if (chip) chip.hidden = false;
    const leg = $("#ex-legend");
    if (leg) leg.hidden = false;
    paintTable();
    renderWatchlist(snap);
    renderGauge(snap); // 상위 16종 밖의 국내 상장 종목을 계기판에 더한다
    if (!sec) return;

    const mcapOf = {};
    (snap.assets || []).concat((snap.watchlist && snap.watchlist.rows) || [])
      .forEach((a) => { mcapOf[String(a.symbol).toUpperCase()] = a; });

    // 거래소별 요약: 아이콘 · 이름 · 스테이블코인 종목 수(원화마켓)
    $("#ex-sum").innerHTML = exs.map((e) => {
      const mine = syms.filter((sym) => L.assets[sym].exchanges[e.id]);
      const krw = mine.filter((sym) => L.assets[sym].exchanges[e.id].markets.includes("KRW")).length;
      return `<li class="ex-sum-i${e.status !== "ok" ? " is-fail" : ""}">
        ${exBadge(e, null, " ex--lg")}
        <span class="ex-sum-t"><b>${esc(e.name)}</b>
          <span class="ex-sum-n">${mine.length}종${mine.length ? ` · 원화마켓 ${krw}종` : ""}${e.service_halt ? ` · <b class="t-watch">거래 중단(${esc(haltSince(e))}~)</b>` : e.status !== "ok" ? " · 이번 수집 실패(직전 값)" : ""}</span></span>
      </li>`;
    }).join("");

    const tracked = (snap.assets || []).length;
    const listedMain = (snap.assets || []).filter((a) => krOf(krKey(a)));
    const shareSum = listedMain.reduce((acc, a) => acc + (a.share || 0), 0);
    const all5 = syms.filter((x) => L.assets[x].count === exs.length && exs.length > 1);
    setLead("kr", syms.length
      ? `상위 ${bold(tracked + "종")} 가운데 ${bold(listedMain.length + "종")}이 국내 원화마켓 거래소에서 거래되며, 발행잔액으로는 ${bold(shareSum.toFixed(1) + "%")}입니다.`
        + (all5.length ? ` ${exs.length}곳 모두 지원하는 종목은 ${all5.map((x) => bold((mcapOf[x] || {}).symbol || x)).join("·")}입니다.` : "")
      : "");

    const okEx = exs.filter((e) => e.status === "ok");
    const haltEx = exs.filter((e) => e.service_halt);
    const fails = exs.filter((e) => e.status !== "ok" && !e.service_halt).map((e) => e.name);
    $("#kr-basis").textContent =
      `출처: ${exs.map((e) => e.name).join("·")} 공개 마켓 목록(${okEx.length}/${exs.length}곳 수집) · 기준 ${fmtTime(L.meta.generated_at)}`
      + (fails.length ? ` · 수집 실패: ${fails.join("·")} — 직전 값 표시` : "")
      + haltEx.map((e) => ` · ${e.name}: ${e.service_halt.since.slice(0, 10)}부터 ${e.service_halt.scope || "거래 중단"}`
        + `(재개 ${e.service_halt.resume || "미정"}, 확인 ${e.service_halt.checked || "-"}) — 중단 전 거래지원 목록을 흐리게 표시`).join("")
      + ". 거래소 티커와 심볼이 같으면 같은 종목으로 봅니다(동명 티커는 다른 토큰일 수 있음). 시작·종료일은 이 수집이 처음 확인한 날로, 거래소 공지일과 다를 수 있습니다.";

    const ev = (L.events || []).slice(0, 12);
    const evWrap = $("#kr-events-wrap");
    if (ev.length) {
      $("#kr-events").innerHTML = ev.map((e) => `<li class="kr-ev kr-ev--${e.kind}">
        <span class="kr-ev-d">${esc(e.date)}</span>
        <span class="kr-ev-k">${esc(EV_KO[e.kind] || e.kind)}</span>
        <span>${esc(EX_NAME[e.exchange] || e.exchange)} <b class="tsym">${esc(e.symbol)}</b> ${e.kind && e.kind.startsWith("warning")
          ? esc(e.label || "유의종목") + (e.basis ? ` <span class="sig-dim">(${esc(e.basis)})</span>` : "")
          : esc(MK_KO[e.market] || e.market) + " 마켓"}</span>
      </li>`).join("");
      evWrap.hidden = false;
    } else evWrap.hidden = true;
    sec.hidden = false;

    const since = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
    const recent = (L.events || []).filter((e) => e.date >= since);
    const nL = recent.filter((e) => e.kind === "listed").length, nD = recent.filter((e) => e.kind === "delisted").length;
    const sig = [];
    // 지금 유의종목으로 지정된 종목(거래소 공지·API 경고) — 종목별로 묶어 한 줄
    const warnBy = {};
    syms.forEach((sym) => Object.entries(L.assets[sym].exchanges).forEach(([id, v]) => {
      if (v.warning) (warnBy[sym] = warnBy[sym] || []).push([id, v]);
    }));
    Object.entries(warnBy).forEach(([sym, list]) => {
      const d = (list.find(([, v]) => v.designation) || [])[1];
      const dg = d && d.designation;
      // 같은 종목의 국내 원화 가격 이탈(USDT 대비)이 관측선을 넘었으면 한 줄에 합친다(신호 칸 5개 절약)
      const px = KRW_SHARE && KRW_SHARE.assets && KRW_SHARE.assets[sym];
      const pxHit = px && (px.rel_grade === "watch" || px.rel_grade === "breach");
      sig.push({ sev: pxHit && px.rel_grade === "breach" ? "breach" : "watch", tab: "issuance", target: "kr-sec", label: "국내 유의종목 지정",
        html: `${esc((mcapOf[sym] || {}).symbol || sym)} 국내 유의종목 — ${list.map(([id]) => esc(EX_NAME[id] || id)).join("·")}`
          + (dg ? ` ${bold(String(dg.since || "").slice(5, 10) + "~")}${dg.deposit_halted ? " · 입금 중단" : ""}${dg.review_until ? ` · 검토 ~${esc(dg.review_until.slice(5))}` : ""}` : "")
          + (pxHit ? ` · 원화 가격 USDT 대비 ${bold((px.rel_usdt_pct > 0 ? "+" : "") + px.rel_usdt_pct.toFixed(Math.abs(px.rel_usdt_pct) >= 100 ? 0 : 1) + "%")}` : "")
          + (dg && dg.source ? ` <span class="sig-dim">· 출처 ${esc(dg.source.split(" — ")[0])}</span>` : "") });
    });
    if (nD) sig.push({ sev: "watch", tab: "issuance", target: "kr-sec", label: "국내 거래지원 종료",
      html: `최근 7일 국내 거래지원 종료 ${bold(nD + "건")} — ${recent.filter((e) => e.kind === "delisted").slice(0, 3)
        .map((e) => esc(`${EX_NAME[e.exchange] || e.exchange} ${e.symbol}`)).join(", ")}` });
    if (nL) sig.push({ sev: "info", tab: "issuance", target: "kr-sec", label: "국내 거래지원 시작",
      html: `최근 7일 국내 거래지원 시작 ${bold(nL + "건")} — ${recent.filter((e) => e.kind === "listed").slice(0, 3)
        .map((e) => esc(`${EX_NAME[e.exchange] || e.exchange} ${e.symbol}`)).join(", ")}` });
    haltEx.forEach((e) => sig.push({ sev: "watch", tab: "issuance", target: "kr-sec", label: "국내 거래소 거래 중단",
      html: `${esc(e.name)} 매매·출금 중단 ${bold(haltSince(e) + "~")} — 재개 ${esc(e.service_halt.resume || "미정")}`
        + `${(e.service_halt.sources || [])[0] ? ` <span class="sig-dim">· 출처 ${esc(e.service_halt.sources[0].name)}</span>` : ""}` }));
    putSignals("listings", sig);
    krPriceSignals();
  }

  // ── 설명 말풍선 ─────────────────────────────────────────
  // 브라우저 기본 title 말풍선은 늦게 뜨거나(데스크톱) 아예 안 떠서(터치) 커서만 '?' 로 바뀌었다.
  // abbr[title] 과 표 칸의 title 을 data-tip 으로 옮겨 바로 뜨는 말풍선으로 보여 준다.
  let TIP = null, TIP_EL = null;
  function tipify(root) {
    (root || document).querySelectorAll("abbr[title], [data-tipify] [title]").forEach((el) => {
      el.dataset.tip = el.getAttribute("title");
      el.removeAttribute("title");
      if (!el.hasAttribute("tabindex") && !/^(A|BUTTON)$/.test(el.tagName)) el.tabIndex = 0;
    });
  }
  function tipShow(el) {
    if (!TIP) return;
    TIP_EL = el;
    TIP.textContent = el.dataset.tip;
    TIP.hidden = false;
    const r = el.getBoundingClientRect(), w = TIP.offsetWidth, h = TIP.offsetHeight;
    const vw = document.documentElement.clientWidth;
    let x = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), vw - w - 8);
    let y = r.bottom + 8;
    if (y + h > window.innerHeight - 8) y = Math.max(8, r.top - h - 8);
    TIP.style.left = x + "px"; TIP.style.top = y + "px";
  }
  function tipHide() { if (TIP) TIP.hidden = true; TIP_EL = null; }
  function initTips() {
    if (TIP) return;
    TIP = document.createElement("div");
    TIP.id = "tip"; TIP.setAttribute("role", "tooltip"); TIP.hidden = true;
    document.body.appendChild(TIP);
    tipify(document);
    const near = (t) => (t && t.closest ? t.closest("[data-tip]") : null);
    document.addEventListener("mouseover", (e) => { const el = near(e.target); if (el) { if (el !== TIP_EL) tipShow(el); } else if (TIP_EL) tipHide(); });
    document.addEventListener("focusin", (e) => { const el = near(e.target); if (el) tipShow(el); });
    document.addEventListener("focusout", () => tipHide());
    // 터치: 탭하면 열고, 다른 곳을 탭하면 닫는다.
    document.addEventListener("click", (e) => { const el = near(e.target); if (el && el.tagName !== "A") tipShow(el); else if (!el) tipHide(); });
    window.addEventListener("scroll", tipHide, { passive: true });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") tipHide(); });
  }

  // ── 부팅 ────────────────────────────────────────────────
  async function boot() {
    let snap, hist;
    try {
      const [a, b] = await Promise.all([
        fetch("data/snapshot.json", { cache: "no-cache" }),
        fetch("data/history.json", { cache: "no-cache" }),
      ]);
      if (!a.ok) throw new Error("snapshot " + a.status);
      snap = await a.json();
      hist = b.ok ? await b.json() : { total_circulating: [], net_30d_pct: [] };
    } catch (e) {
      $("#verdict-label").textContent = "데이터를 불러오지 못했습니다";
      $("#verdict-note").textContent =
        "data/snapshot.json 이 없습니다. python etl/fetch.py 를 실행한 뒤 새로고침하십시오.";
      console.error(e);
      return;
    }

    // 주요 신호의 "보기": 해당 탭을 열고 그 절로 내려간다.
    $("#signals").addEventListener("click", (e) => {
      const a = e.target.closest ? e.target.closest(".sig-go") : null;
      if (!a) return;
      e.preventDefault();
      const tab = document.getElementById("tab-" + a.dataset.tab);
      if (tab) tab.click();
      if (a.dataset.filter) {
        const chip = document.querySelector(`.tbl-tools .chip[data-f="${a.dataset.filter}"]`);
        if (chip) chip.click();
      }
      if (a.dataset.row && jumpToRow(a.dataset.row)) return;
      const target = a.dataset.target && document.getElementById(a.dataset.target);
      if (target) requestAnimationFrame(() => target.scrollIntoView({ block: "start" }));
    });

    {
      const wm = snap.watchlist && snap.watchlist.meta;
      FX_KRW = (wm && wm.fx_rates && wm.fx_rates.KRW) || null;
      FX_DATE = (wm && wm.fx_date) || "";
      FX_EUR = (wm && wm.fx_rates && wm.fx_rates.EUR) || null;
    }
    initTips();
    GRADE_THR = (snap.meta && snap.meta.thresholds) || {};
    renderStatus(snap);
    renderGauge(snap);
    renderTable(snap);
    renderWatchlist(snap);
    initAssetPop(); // 계기판·표를 다 그린 뒤 한 번만 건다

    renderThresholds(snap.meta.thresholds, snap.watchlist && snap.watchlist.meta);
    initTrend(hist);
    renderTotalTrend(snap, hist);
    loadChainHistory();

    bars($("#mech-bars"), snap.by_mechanism.map((m) => ({
      label: m.label, share: m.share, amount: m.amount, algo: m.mechanism === "algorithmic",
    })));
    // 상위 6개 통화 + 감시 통화(KRW·JPY)는 규모와 관계없이 항상 보인다.
    const pinned = (snap.watchlist && snap.watchlist.meta && snap.watchlist.meta.pinned_currencies) || [];
    const curTop = snap.by_peg_currency.slice(0, 6);
    pinned.forEach((cur) => {
      if (curTop.some((c) => c.currency === cur)) return;
      const hit = snap.by_peg_currency.find((c) => c.currency === cur);
      curTop.push(hit ? { ...hit, pinned: true } : { currency: cur, share: 0, amount: 0, pinned: true });
    });
    bars($("#cur-bars"), curTop.map((c) => ({
      label: c.currency, share: c.share, amount: c.amount,
      pinned: c.pinned || pinned.includes(c.currency),
    })));
    // 시장 가격이 없어 액면($1)으로 계상한 종목 — 총계·비중에 들어가 있지만 실제 가치는 확인 못 함.
    const fv = snap.face_valued, fvEl = $("#mech-facevalued");
    if (fvEl && fv && fv.count) {
      const names = (fv.top || []).slice(0, 3).map((x) => x.symbol).join(", ");
      fvEl.textContent = `시장 가격이 없어 액면 $1로 계상한 종목 ${fv.count}종($${usd(fv.usd)}, 총액의 ${fv.share_pct.toFixed(2)}%): ${names}${fv.count > 3 ? " 등" : ""}. 실제 가치는 이보다 작을 수 있습니다.`;
      fvEl.hidden = false;
    }
    const dr = snap.source_dropped, drEl = $("#mech-dropped");
    if (drEl && dr && (dr.items || []).length) {
      const list = dr.items.map((x) => `${x.symbol}($${usd(x.last_mcap_usd)}${x.yield_bearing ? ", 이자부" : ""})`).join(", ");
      drEl.textContent = `원천(DefiLlama) 목록에서 최근 7일 안에 통째로 빠진 종목: ${list}. 합계 $${usd(dr.usd)}만큼 총 발행잔액이 줄어 보입니다. 원천의 분류 변경인지 일시 누락인지 확인되지 않아 값을 채워 넣지 않았습니다.`;
      drEl.hidden = false;
    }
    const sbx = (snap.source_breaks && snap.source_breaks.items) || [], sbEl = $("#mech-breaks");
    if (sbEl && sbx.length) {
      sbEl.textContent = "원천 집계가 끊긴 종목: " + sbx.map((x) => `${x.symbol}(${fmtDay(x.since)}부터, `
        + `${x.kind === "confirmed" ? "집계 방식 변경 — 출처 확인" : "체인 몫 급감 — 변경·누락 여부 확인 중"})`).join(", ")
        + ". 끊긴 앞뒤 값을 비교한 1·7·30일 증감률은 실제 발행·상환이 아니어서 단절 뒤 2·8·31일 동안 증감률과 상환 등급에서 뺍니다. "
        + "나머지 종목과 합계는 정상 게시합니다.";
      sbEl.title = sbx.map((x) => `${x.symbol}: ${x.reason || ""}`).join("\n");
      sbEl.hidden = false;
    }
    renderCrosscheck(snap);
    const pc = snap.peg_candidates, pcEl = $("#cur-candidates");
    if (pcEl && pc && (pc.items || []).length) {
      pcEl.innerHTML = "감시목록 밖 원화·엔화 페그 종목: " + pc.items.slice(0, 6).map((x) =>
        `${esc(x.symbol)}(${esc(x.peg_currency)} ${Math.round(x.circulating).toLocaleString()}${x.new ? ", <b>새로 나타남</b>" : ""})`).join(", ")
        + (pc.items.length > 6 ? " 등" : "") + ". 편입 여부는 발행사 1차 자료 확인 후 정합니다.";
      pcEl.hidden = false;
    }
    const uv = snap.unvalued, uvEl = $("#cur-unvalued");
    if (uvEl && uv && uv.count) {
      const tops = (uv.top || []).slice(0, 3).map((u) => `${u.symbol}(${u.peg_currency} ${localAmt(u.circulating, u.peg_currency).replace(" " + u.peg_currency, "")})`);
      uvEl.textContent = `가격·환율이 없어 USD 환산과 위 비중에서 뺀 종목 ${uv.count}종: ${tops.join(", ")}${uv.count > 3 ? " 등" : ""}.`;
      uvEl.hidden = false;
    }
    bars($("#chain-bars"), snap.by_chain.slice(0, 8).map((c) => ({
      label: c.chain, share: c.share, amount: c.amount,
    })));

    try {
      const r = await fetch("data/weekly.json", { cache: "no-cache" });
      if (r.ok) renderWeekly(await r.json());
    } catch (e) {
      console.info("weekly.json 없음 — 이번 주 요약 생략");
    }
    try {
      const r = await fetch("data/bridges.json", { cache: "no-cache" });
      if (r.ok) renderBridges(await r.json());
    } catch (e) {
      console.info("bridges.json 없음 — 브리지 의존도 생략");
    }
    try {
      const r = await fetch("data/regulatory.json", { cache: "no-cache" });
      if (r.ok) renderRegulatory(await r.json());
    } catch (e) {
      console.info("regulatory.json 없음 — 규제 요건 비교 생략");
    }
    try {
      const r = await fetch("data/depeg_events.json", { cache: "no-cache" });
      if (r.ok) renderDepeg(await r.json());
    } catch (e) {
      console.info("depeg_events.json 없음 — 디페그 사건 기록 생략");
    }

    // 동결 데이터는 Etherscan 키가 있을 때만 생성된다. 없으면 섹션을 숨긴 채 넘어간다.
    try {
      const r = await fetch("data/freeze.json", { cache: "no-cache" });
      if (r.ok) renderFreeze(await r.json());
    } catch (e) {
      console.info("freeze.json 없음 — 동결 섹션 생략");
    }

    // 김치프리미엄은 키 없이 항상 생성된다.
    let premiumShown = false;
    try {
      const [pr, ph] = await Promise.all([
        fetch("data/premium.json", { cache: "no-cache" }),
        fetch("data/premium_history.json", { cache: "no-cache" }),
      ]);
      if (pr.ok) { renderPremium(await pr.json(), ph.ok ? await ph.json() : null); premiumShown = true; }
    } catch (e) {
      console.info("premium.json 없음 — 프리미엄 섹션 생략");
    }


    // 원화마켓 스테이블코인 거래대금
    try {
      const r = await fetch("data/krw_volume.json", { cache: "no-cache" });
      if (r.ok) {
        const kvj = await r.json();
        KRW_SHARE = kvj.share24h || null; // 표의 '국내 거래소' 칸은 아래 거래지원 목록을 읽은 뒤 다시 그린다
        renderKrwVolume(kvj, snap.watchlist && snap.watchlist.meta && snap.watchlist.meta.fx_rates && snap.watchlist.meta.fx_rates.KRW);
        renderKvWatch(kvj.watch_daily, kvj.share24h, snap);
      }
    } catch (e) {
      console.info("krw_volume.json 없음 — 원화 거래대금 생략");
    }

    // 국내 거래소 거래지원 현황
    try {
      const r = await fetch("data/listings.json", { cache: "no-cache" });
      if (r.ok) renderListings(await r.json(), snap);
    } catch (e) {
      console.info("listings.json 없음 — 국내 거래지원 표시 생략");
    }

    // 국내 거래소 입출금 상태·출금 수수료(거래지원 목록을 읽은 뒤 — 거래소 아이콘·미수집 칸 표시에 씀)
    try {
      const r = await fetch("data/wallet.json", { cache: "no-cache" });
      if (r.ok) renderWallet(await r.json());
    } catch (e) {
      console.info("wallet.json 없음 — 입출금 상태 생략");
    }

    // 최근 30일 온체인 이체 건수
    try {
      const r = await fetch("data/onchain_tx.json", { cache: "no-cache" });
      if (r.ok) renderOnchainTx(await r.json());
    } catch (e) {
      console.info("onchain_tx.json 없음 — 이체 건수 생략");
    }

    // 오늘의 뉴스 요약
    try {
      const r = await fetch("digest/news_digest.json", { cache: "no-cache" });
      if (r.ok) renderDigest(await r.json());
    } catch (e) {
      console.info("news_digest.json 없음 — 뉴스 요약 생략");
    }

    // 최근 24시간 뉴스 헤드라인(RSS, 키 불필요)
    try {
      const r = await fetch("data/news.json", { cache: "no-cache" });
      if (r.ok) renderNews(await r.json());
    } catch (e) {
      console.info("news.json 없음 — 뉴스 섹션 생략");
    }

    // 어테스테이션 시차는 손으로 갱신되는 데이터다.
    try {
      const r = await fetch("data/attestation.json", { cache: "no-cache" });
      if (r.ok) renderAttestation(await r.json());
    } catch (e) {
      console.info("attestation.json 없음 — 어테스테이션 섹션 생략");
    }

    // 정적 스냅숏을 그린 뒤, 프리미엄만 브라우저가 직접 실시간으로 갱신한다.
    if (premiumShown && !PAST_SHA) {
      if (!document.hidden) liveTick();
      setInterval(() => { if (!document.hidden) liveTick(); }, 60000);
      document.addEventListener("visibilitychange", () => { if (!document.hidden) liveTick(); });
    }
  }

  // ── 테마 토글 ──────────────────────────────────────────
  function initTheme() {
    const btn = $("#theme-toggle");
    if (!btn) return;
    const apply = (t) => {
      document.documentElement.dataset.theme = t;
      try { localStorage.setItem("scw-theme", t); } catch (e) {}
      btn.setAttribute("aria-label", t === "dark" ? "라이트 모드로 전환" : "다크 모드로 전환");
      btn.textContent = t === "dark" ? "라이트" : "다크";
    };
    const cur = document.documentElement.dataset.theme || "light";
    apply(cur === "dark" ? "dark" : "light");
    btn.addEventListener("click", () => {
      apply(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
    });
  }

  // ── 과거 시점 보기(?at=YYYY-MM-DD) ─────────────────────────
  // 배포 저장소가 매 회차 data/ 를 커밋하므로, 그날(KST) 마지막 커밋의 데이터 파일을 그대로
  // 불러와 같은 화면으로 다시 그린다. 그 시점에 없던 파일(나중에 생긴 기능)은 해당 절이 숨겨진다.
  // 어느 저장소에서 배포됐는지는 배포 단계가 써 넣는 source.json({repo, prefix})으로 알고,
  // 없으면 주소(<owner>.github.io/<repo>/)에서 추정한다(이 경우 사이트가 저장소의 site/ 아래에 있음).
  async function pastSource() {
    try {
      const r = await fetch("source.json", { cache: "no-store" });
      if (r.ok) { const j = await r.json(); if (j && j.repo) return { repo: j.repo, prefix: j.prefix || "" }; }
    } catch (e) {}
    const h = location.hostname;
    if (!h.endsWith(".github.io")) return null;
    const seg = location.pathname.split("/").filter(Boolean)[0];
    return { repo: h.split(".")[0] + "/" + (seg && !seg.includes(".") ? seg : h), prefix: "site/" };
  }
  async function pastMode() {
    let at = null;
    try { at = new URLSearchParams(location.search).get("at"); } catch (e) {}
    const inp = $("#past-date"), go = $("#past-go");
    if (inp && go) {
      inp.max = new Date(Date.now() + 9 * 3.6e6).toISOString().slice(0, 10);
      if (at) inp.value = at;
      go.onclick = () => {
        const u = new URL(location.href);
        if (inp.value) u.searchParams.set("at", inp.value); else u.searchParams.delete("at");
        location.href = u.toString();
      };
    }
    if (!at || !/^\d{4}-\d{2}-\d{2}$/.test(at)) return null;
    const until = new Date(at + "T23:59:59+09:00").toISOString();
    const band = document.createElement("div");
    band.className = "past-band";
    band.innerHTML = `과거 시점 보기: <b>${esc(at)}</b> (KST) 마지막 수집분을 불러오는 중… · <a href="${esc(location.pathname)}">지금 데이터로 돌아가기</a>`;
    document.body.prepend(band);
    try {
      const src = await pastSource();
      if (!src) throw new Error("배포 저장소를 알 수 없음");
      const r = await fetch(`https://api.github.com/repos/${src.repo}/commits?path=${src.prefix}data/snapshot.json&until=${encodeURIComponent(until)}&per_page=1`);
      if (!r.ok) throw new Error("GitHub API " + r.status);
      const js = await r.json();
      if (!js.length) throw new Error("그 날짜 이전 수집분 없음");
      const sha = js[0].sha, when = js[0].commit && js[0].commit.committer && js[0].commit.committer.date;
      const base = `https://raw.githubusercontent.com/${src.repo}/${sha}/${src.prefix}`;
      const orig = window.fetch.bind(window);
      window.fetch = (u, o) => (typeof u === "string" && /^data\/[^/]+\.json$/.test(u) ? orig(base + u, o) : orig(u, o));
      band.innerHTML = `과거 시점 보기: <b>${esc(at)}</b> — ${esc(fmtTime(when))} 커밋(${esc(sha.slice(0, 7))})의 데이터입니다. 그 뒤에 생긴 기능은 보이지 않을 수 있습니다. · <a href="${esc(location.pathname)}">지금 데이터로 돌아가기</a>`;
      return sha;
    } catch (e) {
      band.innerHTML = `과거 시점을 불러오지 못했습니다(${esc(e.message)}). 지금 데이터를 보여 줍니다. · <a href="${esc(location.pathname)}">새로고침</a>`;
      return null;
    }
  }

  initTheme();
  initTabs();
  pastMode().then((sha) => { PAST_SHA = sha; boot(); });
})();

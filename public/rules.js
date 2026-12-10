// 物件の条件判定とAIスコア（Grimoire-pkb 03.13 の条件シートに準拠）
// 判定はデータ（housing_db.json）の各項目から毎回計算する。ブラウザと Node の両方で動く。
(function (root) {
  const TOYOSU = { lat: 35.6551, lng: 139.7963 };

  // 03.13 2.1 エリア: 東京23区（練馬・足立・葛飾・江戸川は11/22の緩和で解禁）・神奈川（田園都市線は溝の口まで）、次点で千葉
  const RELAXED_WARDS = ['練馬区', '足立区', '葛飾区', '江戸川区'];
  // 03.13 4.1: 田園都市線は溝の口まで。梶が谷より先は対象外（11/22以降は次点エリアとして扱う）
  const DENENTOSHI_BEYOND = ['梶が谷', '梶ヶ谷', '宮崎台', '宮前平', '鷺沼', 'たまプラーザ', 'あざみ野', '江田', '市が尾', '藤が丘', '青葉台', '田奈', '長津田', 'つくし野', 'すずかけ台', '南町田', 'つきみ野', '中央林間'];

  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  // x0 で y0、x1 で y1 になる直線（範囲外は端の値）
  const lin = (x, x0, y0, x1, y1) => {
    const t = clamp((x - x0) / (x1 - x0), 0, 1);
    return y0 + (y1 - y0) * t;
  };
  const man = (n) => (Number(n) / 10000).toFixed(1) + '万';

  function minInitialCost(p, proposals) {
    const prs = (proposals || []).filter((pr) => pr.property_id === p.id && pr.total_initial_cost_yen);
    if (prs.length === 0) return null;
    return prs.reduce((best, pr) => (best === null || pr.total_initial_cost_yen < best.total_initial_cost_yen ? pr : best), null);
  }

  function parseLdk(detail) {
    const s = String(detail || '');
    let m = s.match(/LDK\s*約?\s*([\d.]+)\s*[帖畳]/);
    if (m) return Number(m[1]);
    m = s.match(/LD\s*約?\s*([\d.]+)\s*[帖畳][^/／]*?K\s*([\d.]+)\s*[帖畳]/);
    if (m) return Number(m[1]) + Number(m[2]);
    m = s.match(/DK\s*約?\s*([\d.]+)\s*[帖畳]/);
    if (m) return Number(m[1]);
    return null;
  }

  function parseRooms(detail) {
    const s = String(detail || '');
    const out = [];
    const re = /(洋室|和室|DEN)[^\d/／]{0,8}?約?\s*([\d.]+)\s*[帖畳]/g;
    let m;
    while ((m = re.exec(s)) !== null) out.push(Number(m[2]));
    return out;
  }

  function parseFloor(info) {
    const s = String(info || '');
    const m = s.match(/(\d+)\s*階(?!建)/);
    const floor = m ? Number(m[1]) : null;
    const t = s.match(/(\d+)\s*階建/);
    const stories = t ? Number(t[1]) : null;
    let elevator = null;
    if (/エレベーター(あり|有)/.test(s)) elevator = true;
    else if (/エレベーター(なし|無)/.test(s)) elevator = false;
    else if (stories !== null && stories >= 6) elevator = true; // 6階建以上はエレベーターがあるとみなす
    return { floor, stories, elevator };
  }

  function bearingJa(from, to) {
    const dLat = to.lat - from.lat;
    const dLng = (to.lng - from.lng) * Math.cos((from.lat * Math.PI) / 180);
    const km = Math.sqrt(dLat * dLat + dLng * dLng) * 111;
    const deg = (Math.atan2(dLng, dLat) * 180) / Math.PI;
    const dirs = ['北', '北東', '東', '南東', '南', '南西', '西', '北西'];
    const dir = dirs[(Math.round(((deg + 360) % 360) / 45)) % 8];
    return { km, dir };
  }

  function judge(p, proposals) {
    const checks = [];
    const add = (key, label, ok, val, reason) => checks.push({ key, label, ok, val, reason: reason || '' });
    const notes = [];

    // 家賃（管理費込）: 17万以下。18万までは「最終手段」（03.13 2.4-4）
    const rent = Number(p.total_monthly_yen);
    if (rent <= 170000) add('rent', '家賃≦17万', true, man(rent));
    else if (rent <= 180000) add('rent', '家賃≦17万', 'warn', man(rent), '家賃が17万円超（18万円までは最終手段）');
    else add('rent', '家賃≦17万', false, man(rent), '家賃が18万円超');

    // 初期費用: 込み込み80万以内。仲介手数料と削れる付帯費用を全部削っても80万を超えるなら不可
    const pr = minInitialCost(p, proposals);
    if (!pr) {
      add('initial', '初期費用≦80万', 'info', '未取得');
    } else {
      const total = pr.total_initial_cost_yen;
      const b = pr.breakdown || {};
      const floorCost = total - (b.brokerage_fee_yen || 0) - (pr.cuttable_amount_yen || 0);
      if (total <= 800000) add('initial', '初期費用≦80万', true, man(total));
      else if (floorCost <= 800000) add('initial', '初期費用≦80万', 'warn', man(total), `初期費用が80万円超（${man(total)}）。仲介手数料などの値引きが前提`);
      else add('initial', '初期費用≦80万', false, man(total), `初期費用が値引きしても80万円を超える（${man(total)}）`);
    }

    // 間取り: 2DK以上（緩和しない）。1LDK＋DEN等の実質2LDKは不可、独立した2部屋が条件
    const fp = String(p.floor_plan || '');
    const fm = fp.match(/^(\d+)\s*S?\s*(LDK|DK|K)/);
    const rooms = fm ? Number(fm[1]) : 0;
    const detail = String(p.layout_detail || '');
    if (/DEN|実質|サービス|納戸/.test(fp) || rooms < 2) {
      add('layout', '2DK以上', false, fp, '2DK以上ではない（1LDK＋DEN等の実質2LDKは不可）');
    } else if (/(DEN|引き戸)(?![^（）()]*記載なし)/.test(detail)) {
      add('layout', '2DK以上', 'warn', fp, 'DEN表記・引き戸の部屋あり（独立した2部屋か要確認）');
    } else {
      add('layout', '2DK以上', true, fp);
    }
    if (/和室/.test(detail)) notes.push({ ok: 'warn', reason: '和室あり（不動産会社には「和室なし」で依頼済み）' });

    // 専有面積
    const area = Number(p.area_sqm);
    add('area', '面積≧50㎡', area >= 50, area + '㎡', area >= 50 ? '' : '専有面積が50㎡未満');

    // 構造: RC・SRC
    const st = String(p.structure || '');
    const rc = /^(SRC|RC|鉄筋コンクリート|鉄骨鉄筋)/.test(st);
    add('structure', 'RC/SRC造', rc, st.replace(/（.*$/, ''), rc ? '' : `RC・SRC造ではない（${st.replace(/（.*$/, '')}）`);

    // 築年数: 25年以内、26〜30年は緩和、30年超はリフォーム済みのみ例外
    const age = Number(p.age_years);
    if (age <= 25) add('age', '築25年以内', true, '築' + age + '年');
    else if (age <= 30) add('age', '築25年以内', 'warn', '築' + age + '年', '築26〜30年（緩和枠）');
    else if (p.renovated) add('age', '築25年以内', 'warn', '築' + age + '年(リフォーム済)', '築30年超だが室内リフォーム済み（例外として要確認）');
    else add('age', '築25年以内', false, '築' + age + '年', '築30年超でリフォームの記録なし');

    // 駅徒歩: 15分以内。16〜20分は子育て世帯が多い・落ち着いた住宅地の物件のみ
    const walk = Number(p.walk_minutes);
    if (walk <= 15) add('walk', '徒歩≦15分', true, '歩' + walk + '分');
    else if (walk <= 20) add('walk', '徒歩≦15分', 'warn', '歩' + walk + '分', '駅徒歩16〜20分（落ち着いた住宅地の物件のみ可）');
    else add('walk', '徒歩≦15分', false, '歩' + walk + '分', '駅徒歩20分超');

    // 通勤: 豊洲まで60分以内が基本、最大70分まで可
    const cm = Number(p.commute_toyosu_min);
    if (cm <= 60) add('commute', '豊洲≦60分', true, '約' + cm + '分');
    else if (cm <= 70) add('commute', '豊洲≦60分', 'warn', '約' + cm + '分', '豊洲まで60分超（最大70分まで可）');
    else add('commute', '豊洲≦60分', false, '約' + cm + '分', '豊洲まで70分超');

    // 階数: 2階以上。エレベーターなしは3階まで（階段搬入を要確認）
    const fl = parseFloor(p.floor_info);
    const flLabel = fl.floor !== null ? fl.floor + '階' : String(p.floor_info || '').slice(0, 8);
    if (fl.floor === 1 || String(p.floor_info || '').startsWith('1階')) add('floor', '2階以上', false, flLabel, '1階');
    else if (fl.elevator === false && fl.floor >= 4) add('floor', '2階以上', false, flLabel, 'エレベーターなしで4階以上');
    else if (fl.elevator === false) add('floor', '2階以上', 'warn', flLabel + '(EVなし)', 'エレベーターなし（階段で家具・家電を運べるか要確認）');
    else if (fl.elevator === null && fl.floor !== null && fl.floor >= 3) add('floor', '2階以上', 'warn', flLabel + '(EV不明)', 'エレベーターの有無が不明（4階以上なら不可、3階なら階段搬入を確認）');
    else add('floor', '2階以上', true, flLabel);

    // 向き: 北・北東・北西は不可
    const dir = String(p.direction || '');
    if (dir.includes('北')) add('direction', '北向き不可', false, dir + '向', '北・北東・北西向き');
    else if (!dir || /記載なし|要確認|不明/.test(dir)) add('direction', '北向き不可', 'warn', '不明', '向きが不明（要確認）');
    else add('direction', '北向き不可', true, dir + '向');

    // ガス: プロパン不可（都市ガス・オール電化）
    const gas = String(p.gas_type || '');
    if (/プロパン|LP/.test(gas)) add('gas', '都市ガス', false, 'プロパン', 'プロパンガス');
    else if (/要確認|記載なし|不明/.test(gas) || !/^(都市ガス)|オール電化/.test(gas)) add('gas', '都市ガス', 'warn', '要確認', 'ガス種別が不明（都市ガスか要確認）');
    else add('gas', '都市ガス', true, gas.startsWith('都市ガス') ? '都市ガス' : 'オール電化');

    // エリア
    const addr = String(p.address || '');
    const stn = String(p.station_info || '');
    if (addr.startsWith('東京都')) {
      const wm = addr.match(/^東京都(.+?区)/);
      if (!wm) add('region', 'エリア', false, '東京都下', '東京23区外');
      else if (RELAXED_WARDS.includes(wm[1])) add('region', 'エリア', 'warn', wm[1], `${wm[1]}（当初の除外区。緩和で解禁）`);
      else add('region', 'エリア', true, wm[1]);
    } else if (addr.startsWith('神奈川県')) {
      const city = (addr.match(/^神奈川県(.+?[市町村])/) || [])[1] || '神奈川県';
      const beyond = DENENTOSHI_BEYOND.find((s) => stn.includes(s));
      if (beyond) add('region', 'エリア', 'warn', city, `田園都市線の溝の口より先（${beyond}）は次点エリア`);
      else add('region', 'エリア', true, city);
      notes.push({ ok: 'info', reason: '神奈川は「23区より条件が明らかに良い物件」の場合に選ぶ' });
    } else if (addr.startsWith('千葉県')) {
      const city = (addr.match(/^千葉県(.+?[市町村])/) || [])[1] || '千葉県';
      add('region', 'エリア', 'warn', city, '千葉は次点エリア（都内への交通の便が良い地域のみ）');
    } else {
      const pref = (addr.match(/^(.+?[都道府県])/) || [])[1] || '不明';
      add('region', 'エリア', false, pref, `条件シートのエリア外（${pref}）`);
    }

    // 必須設備（データで「なし」と分かっているものだけ判定）
    const eq = p.equipments || {};
    if (eq.auto_lock === false) add('auto_lock', 'オートロック', false, 'なし', 'オートロックなし');
    if (eq.delivery_box === false) add('delivery_box', '宅配ボックス', false, 'なし', '宅配ボックスなし');

    // 契約形態: 定期借家は不可
    if (/定期借家/.test(String(p.contract_terms || ''))) add('contract', '普通借家', false, '定期借家', '定期借家');

    const fails = checks.filter((c) => c.ok === false);
    const warns = checks.filter((c) => c.ok === 'warn').concat(notes.filter((n) => n.ok === 'warn'));
    const status = fails.length > 0 ? 'FAIL' : warns.length > 0 ? 'RELAXED' : 'PASS';

    // ===== AIスコア（100点満点 = 条件の合い具合 40点 ＋ 希望の満たし具合 60点） =====
    // 条件: 必須条件を全部満たすと40点。緩和・要確認が1つあるごとに6点減（最低10点）。必須条件NGは0点で、合計も30点が上限
    const fit = status === 'PASS' ? 40 : status === 'RELAXED' ? Math.max(10, 40 - warns.length * 6) : 0;
    const ldk = parseLdk(detail);
    const roomSizes = parseRooms(detail);
    const bedroom = roomSizes.length ? Math.max(...roomSizes) : null;
    const initTotal = pr ? pr.total_initial_cost_yen : null;
    // 区間ごとの直線: pts([[x0,y0],[x1,y1],...], x)
    const pw = (pts, x) => {
      if (x <= pts[0][0]) return pts[0][1];
      for (let i = 1; i < pts.length; i++) if (x <= pts[i][0]) return lin(x, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
      return pts[pts.length - 1][1];
    };
    const tier2 = [['garbage_24h', '24hゴミ'], ['floor_heating', '床暖'], ['reheating_bath', '追焚'], ['washlet', '温水便座']].filter(([k]) => eq[k]);
    const breakdown = [
      { label: '必須条件の合い具合', max: 40, pts: fit, note: status === 'PASS' ? 'すべてクリア' : status === 'RELAXED' ? `緩和・要確認 ${warns.length}件` : '必須条件NG' },
      { label: '家賃', max: 12, pts: pw([[145000, 12], [170000, 4], [180000, 0]], rent), note: man(rent) },
      { label: '初期費用', max: 9, pts: initTotal === null ? 4.5 : pw([[650000, 9], [800000, 4], [900000, 0]], initTotal), note: initTotal === null ? '未取得（半分で仮置き）' : man(initTotal) },
      { label: '広さ', max: 6, pts: area < 50 ? 0 : pw([[50, 2], [65, 6]], area), note: area + '㎡' },
      { label: '豊洲通勤', max: 6, pts: pw([[35, 6], [60, 2], [70, 0]], cm), note: '約' + cm + '分' },
      { label: '駅徒歩', max: 6, pts: pw([[5, 6], [15, 2], [20, 0]], walk), note: walk + '分' },
      { label: '築年数', max: 5, pts: age > 30 ? (p.renovated ? 1.5 : 0) : pw([[10, 5], [25, 2], [30, 0]], age), note: '築' + age + '年' },
      { label: '浴室乾燥機（Tier1）', max: 5, pts: eq.bath_dryer ? 5 : 0, note: eq.bath_dryer ? 'あり' : 'なし' },
      { label: 'LDK10〜12畳（Tier1）', max: 4, pts: ldk === null ? 1.5 : ldk >= 12 ? 4 : ldk >= 10 ? 3 : ldk >= 8 ? 1 : 0, note: ldk === null ? '不明' : ldk.toFixed(1) + '畳' },
      { label: '寝室6畳（Tier1）', max: 3, pts: bedroom === null ? 1 : bedroom >= 6 ? 3 : bedroom >= 5 ? 1.5 : 0, note: bedroom === null ? '不明' : bedroom + '畳' },
      { label: 'Tier2設備', max: 4, pts: tier2.length, note: tier2.map(([, l]) => l).join('・') || 'なし' },
    ];
    let score = Math.round(breakdown.reduce((s, b) => s + b.pts, 0));
    if (status === 'FAIL') score = Math.min(score, 30);
    score = clamp(score, 0, 100);

    const reasons = fails.map((c) => c.reason).concat(warns.map((c) => '⚠️ ' + c.reason));

    const userOut = String(p.status || '').startsWith('見送り（');
    const out = status === 'FAIL' || userOut;
    const outReason = status === 'FAIL' ? '必須条件NG' : userOut ? p.status : '';

    let pos = null;
    if (typeof p.lat === 'number' && typeof p.lng === 'number') pos = bearingJa(TOYOSU, { lat: p.lat, lng: p.lng });

    return { status, checks, notes, reasons, score, breakdown, out, outReason, pos, initialCost: initTotal };
  }

  function addedDate(p, proposals) {
    if (p.added_date) return p.added_date;
    const ds = (proposals || []).filter((pr) => pr.property_id === p.id && pr.proposed_date).map((pr) => pr.proposed_date).sort();
    return ds[0] || '';
  }

  const api = { judge, addedDate, TOYOSU, bearingJa };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.HousingRules = api;
})(typeof window !== 'undefined' ? window : globalThis);

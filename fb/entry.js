/* Puente con Supabase. GitHub Actions lo empaqueta en www/js/fb.js.
   Ofrece a la app la MISMA interfaz que tenía con Firebase (window.FBX), así el resto del código casi no cambia.
   Todos los registros viven en la tabla «docs» (path, parent, id, data, su); se escribe solo con la función fb_write
   (que revisa permisos) y se lee con las reglas de la tabla. */
import { createClient } from '@supabase/supabase-js';

let sb = null, cfgS = null, cur = '', sess = null, nCh = 0, bootP = Promise.resolve();
const OVERLAP = 15000;   /* al pedir «lo nuevo desde…» se repiten 15 s para no perder nada */

function err(e, def) {
  if (e && e.code && /^(auth|permission|not-found|unavailable)/.test(e.code)) return e;
  const m = String((e && (e.message || e.msg || e.error_description)) || e || def || 'Error');
  const x = new Error(m);
  const c = (e && (e.code || e.error_code)) || '';
  if (/invalid_credentials|Invalid login/i.test(c + ' ' + m)) x.code = 'auth/invalid-credential';
  else if (/user_already_exists|already registered/i.test(c + ' ' + m)) x.code = 'auth/email-already-in-use';
  else if (/weak_password|Password should be/i.test(c + ' ' + m)) x.code = 'auth/weak-password';
  else if (/over_request_rate_limit|rate limit|too many/i.test(c + ' ' + m)) x.code = 'auth/too-many-requests';
  else if (/permission-denied|42501|row-level security|JWT/i.test(c + ' ' + m)) x.code = 'permission-denied';
  else if (/not-found/.test(m)) x.code = 'not-found';
  else if (/Failed to fetch|NetworkError|fetch failed|Load failed|network/i.test(m)) x.code = 'unavailable';
  return x;
}
const conv = r => { const o = Object.assign({}, r.data || {}); o.su = Number(o.su) || (r.su ? Date.parse(r.su) : 0); return o; };
const iso = ms => new Date(Math.max(0, Number(ms) || 0)).toISOString();
const okConds = (d, conds) => conds.every(([f, op, v]) => {
  if (f === 'su') return true;
  const x = d[f] === undefined || d[f] === null ? null : String(d[f]);
  if (op === '==') return x === String(v);
  if (op === 'in') return v.map(String).includes(x);
  return true;
});

window.FBX = {
  real: true, supabase: true,
  init(config) {
    if (sb) return;
    cfgS = config;
    /* Con «boot» (app Ventas con envío en segundo plano), la renovación de sesión la maneja la app:
       al abrirse, primero toma la sesión que haya renovado el servicio de Android y después renueva ella. */
    const manual = typeof config.boot === 'function';
    sb = createClient(config.url, config.key, { auth: { persistSession: true, autoRefreshToken: !manual, detectSessionInUrl: false, storageKey: 'xplus-sb' } });
    sb.auth.onAuthStateChange((ev, s) => {
      sess = s; cur = s && s.user ? s.user.id : ''; if (s && s.access_token) sb.realtime.setAuth(s.access_token);
      if ((ev === 'TOKEN_REFRESHED' || ev === 'SIGNED_IN') && typeof config.onToken === 'function') { try { config.onToken(s); } catch (e) { } }
    });
    if (manual) bootP = (async () => { try { const t = await config.boot(); if (t && t.refresh_token) await sb.auth.setSession(t); } catch (e) { } try { sb.auth.startAutoRefresh(); } catch (e) { } })();
  },
  uid: () => cur,
  refreshToken: () => (sess ? sess.refresh_token : ''),
  session: () => sess,
  onAuth(cb) {
    let last = null;
    const fire = id => { if (id !== last) { last = id; cb(id); } };
    bootP.then(() => sb.auth.getSession()).then(r => { sess = r.data.session; cur = sess && sess.user ? sess.user.id : ''; fire(cur); }).catch(() => fire(''));
    const { data } = sb.auth.onAuthStateChange((ev, s) => { if (ev === 'INITIAL_SESSION') return; fire(s && s.user ? s.user.id : ''); });
    return () => data.subscription.unsubscribe();
  },
  async signIn(email, pass) {
    const { data, error } = await sb.auth.signInWithPassword({ email, password: pass });
    if (error) throw err(error); sess = data.session; cur = data.user.id; return cur;
  },
  async signUp(email, pass) {
    const { data, error } = await sb.auth.signUp({ email, password: pass });
    if (error) throw err(error);
    if (!data.user || !data.session) {
      /* Si «Confirm email» sigue activo en Supabase, no llega sesión */
      const x = new Error('En Supabase falta apagar «Confirm email» (Authentication → Sign In / Providers)'); x.code = 'auth/confirm-email'; throw x;
    }
    if (data.user.identities && !data.user.identities.length) { const x = new Error('Ese usuario ya existe'); x.code = 'auth/email-already-in-use'; throw x; }
    sess = data.session; cur = data.user.id; return cur;
  },
  /* Renueva la sesión (el Catálogo la usa cuando Supabase dice «sesión expirada», p. ej. después de dormir la tablet) */
  async refresh() {
    const { data, error } = await sb.auth.refreshSession();
    if (error || !data || !data.session) throw err(error || new Error('permission-denied: sin sesión'));
    sess = data.session; cur = sess.user ? sess.user.id : ''; try { sb.realtime.setAuth(sess.access_token); } catch (e) { } return cur;
  },
  async signOut() { try { await sb.auth.signOut(); } catch (e) { } sess = null; cur = ''; },
  async changePass(pass) { const { error } = await sb.auth.updateUser({ password: pass }); if (error) throw err(error); },
  /* Crea la cuenta de un empleado sin cerrar la sesión del administrador (cliente aparte, sin guardar sesión) */
  async createUser(email, pass) {
    const s2 = createClient(cfgS.url, cfgS.key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: 'xplus-sec-' + Date.now() } });
    const { data, error } = await s2.auth.signUp({ email, password: pass });
    if (error) throw err(error);
    if (!data.user || (data.user.identities && !data.user.identities.length)) { const x = new Error('Ese usuario ya existe'); x.code = 'auth/email-already-in-use'; throw x; }
    try { await s2.auth.signOut(); } catch (e) { }
    return data.user.id;
  },
  async get(path) {
    const { data, error } = await sb.from('docs').select('data,su').eq('path', path).maybeSingle();
    if (error) throw err(error); return data ? conv(data) : null;
  },
  /* Solo la hora del último cambio de un registro (dato muy pequeño): el Catálogo la revisa cada 10 s por si el aviso en vivo no llega */
  async su(path) {
    const { data, error } = await sb.from('docs').select('su').eq('path', path).maybeSingle();
    if (error) throw err(error); return data ? String(data.su) : null;
  },
  /* ops: [{ path, data, merge, inc, exists }] — la hora del servidor (su) la pone Supabase. */
  /* Envía en paquetes pequeños (máx. 100 registros o ~500 KB) para que una señal débil no corte un paquete grande.
     onGroup(paquete) avisa cada paquete confirmado: así, si se corta, se sigue desde el siguiente sin repetir nada. */
  async write(ops, onProg, onGroup) {
    const groups = []; let g = [], size = 0;
    ops.forEach(o => {
      const x = { path: o.path, data: o.data || {}, merge: !!o.merge };
      if (o.inc && Object.keys(o.inc).length) x.inc = o.inc;
      if (o.exists) x.exists = true;
      const z = JSON.stringify(x).length;
      if (g.length && (size + z > 500000 || g.length >= 100)) { groups.push(g); g = []; size = 0; }
      g.push(x); size += z;
    });
    if (g.length) groups.push(g);
    for (let i = 0; i < groups.length; i++) {
      if (onProg) onProg(i, groups.length);
      const { error } = await sb.rpc('fb_write', { ops: groups[i] });
      if (error) throw err(error);
      if (onGroup) onGroup(groups[i]);
    }
    if (onProg) onProg(groups.length, groups.length);
  },
  async update(path, data, inc) { await this.write([{ path, data, merge: true, inc, exists: true }]); },
  /* Consulta una carpeta (de 1000 en 1000). conds: [[campo, operador, valor]] — «su» es la hora del último cambio (ms) */
  /* Las carpetas con fotos se piden de a poco: un paquete grande pasaba el límite de tiempo de Supabase
     («statement timeout»). Si aun así tarda demasiado, el paquete se parte a la mitad y se reintenta. */
  async query(colPath, conds, onPage) {
    const out = [], col = colPath.split('/').pop();
    let from = 0, size = /^(pimg|cimg|customers)$/.test(col) ? 50 : 500;
    for (;;) {
      let q = sb.from('docs').select('id,data,su').eq('parent', colPath);
      (conds || []).forEach(([f, op, v]) => {
        if (f === 'su') q = q.gt('su', iso(Number(v) - OVERLAP));
        else if (op === '==') q = q.eq('data->>' + f, String(v));
        else if (op === 'in') q = q.in('data->>' + f, v.map(String));
      });
      const { data, error } = await q.order('su', { ascending: true }).order('path', { ascending: true }).range(from, from + size - 1);
      if (error) {
        if (size > 5 && /statement timeout|57014/i.test((error.message || '') + ' ' + (error.code || ''))) { size = Math.max(5, Math.floor(size / 2)); continue; }
        throw err(error);
      }
      const rows = (data || []).map(r => ({ id: r.id, data: conv(r) }));
      if (onPage && rows.length) onPage(rows); else out.push(...rows);
      if (!data || data.length < size) break;
      from += data.length;
    }
    return out;
  },
  /* Escucha una carpeta: primero trae lo que falte y luego avisa cada cambio al instante.
     Si la conexión se corta y vuelve, se trae otra vez lo nuevo desde el último cambio visto. */
  listen(colPath, conds, cb, onErr) {
    let stop = false, maxSu = 0, busy = false;
    const suC = (conds || []).find(c => c[0] === 'su'); if (suC) maxSu = Number(suC[2]) || 0;
    const other = (conds || []).filter(c => c[0] !== 'su');
    const seen = rows => rows.forEach(r => { if (r.data.su > maxSu) maxSu = r.data.su; });
    const catchUp = async () => {
      if (busy || stop) return; busy = true;
      try {
        const cs = other.slice(); if (maxSu) cs.push(['su', '>', maxSu]);
        await this.query(colPath, cs, rows => { if (stop) return; seen(rows); cb(rows.map(r => ({ id: r.id, type: 'added', data: r.data }))); });
      } catch (e) { if (onErr) onErr(err(e)); } finally { busy = false; }
    };
    const ch = sb.channel('l' + (++nCh) + '-' + Date.now())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'docs', filter: 'parent=eq.' + colPath }, pl => {
        const r = pl.new; if (stop || !r || !r.path) return;
        const d = conv(r); if (!okConds(d, other)) return;
        if (d.su > maxSu) maxSu = d.su;
        cb([{ id: r.id, type: 'modified', data: d }]);
      })
      .subscribe((st, e) => {
        if (stop) return;
        if (st === 'SUBSCRIBED') catchUp();
        else if ((st === 'CHANNEL_ERROR' || st === 'TIMED_OUT') && onErr) onErr(err(e || new Error('unavailable: ' + st)));
      });
    const iv = setInterval(() => { if (!stop && navigator.onLine) catchUp(); }, 120000);   /* respaldo por si se perdió un aviso */
    return () => { stop = true; clearInterval(iv); try { sb.removeChannel(ch); } catch (e) { } };
  },
  listenDoc(path, cb, onErr) {
    let stop = false, last = '#';
    const emit = d => { const j = JSON.stringify(d); if (j !== last) { last = j; cb(d); } };
    const load = () => this.get(path).then(d => { if (!stop) emit(d); }).catch(e => { if (onErr) onErr(err(e)); });
    const ch = sb.channel('d' + (++nCh) + '-' + Date.now())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'docs', filter: 'path=eq.' + path }, pl => {
        if (stop) return; const r = pl.new; emit(r && r.path ? conv(r) : null);
      })
      .subscribe((st, e) => {
        if (stop) return;
        if (st === 'SUBSCRIBED') load();
        else if ((st === 'CHANNEL_ERROR' || st === 'TIMED_OUT') && onErr) onErr(err(e || new Error('unavailable: ' + st)));
      });
    const iv = setInterval(() => { if (!stop && navigator.onLine) load(); }, 120000);
    return () => { stop = true; clearInterval(iv); try { sb.removeChannel(ch); } catch (e) { } };
  },
  /* App Ventas: al ir a segundo plano deja de renovar (lo hace el servicio); al volver toma la sesión más nueva */
  pauseRefresh() { try { sb.auth.stopAutoRefresh(); } catch (e) { } },
  async resumeRefresh(t) { try { if (t && t.refresh_token) await sb.auth.setSession(t); } catch (e) { } try { sb.auth.startAutoRefresh(); } catch (e) { } },
  async del(path) { const { error } = await sb.rpc('fb_del', { p: path }); if (error) throw err(error); },
  /* ---------- Fotos del Catálogo (Supabase Storage, carpeta pública «fotos») ---------- */
  fotoUrl(name) { return cfgS.url.replace(/\/+$/, '') + '/storage/v1/object/public/fotos/' + name; },
  async fotoSubir(name, blob) {
    const { error } = await sb.storage.from('fotos').upload(name, blob, { contentType: blob.type || 'image/jpeg', cacheControl: '31536000', upsert: true });
    if (error) throw err(error);
  },
  async fotoLista(folder) {
    const out = [];
    for (let off = 0; ; off += 1000) {
      const { data, error } = await sb.storage.from('fotos').list(folder, { limit: 1000, offset: off, sortBy: { column: 'name', order: 'asc' } });
      if (error) throw err(error);
      (data || []).forEach(f => { if (f && f.name && f.id) out.push({ name: f.name, t: f.updated_at || f.created_at || '' }); });
      if (!data || data.length < 1000) break;
    }
    return out;
  },
  async fotoBorrar(names) {
    for (let i = 0; i < names.length; i += 100) {
      const { error } = await sb.storage.from('fotos').remove(names.slice(i, i + 100));
      if (error) throw err(error);
    }
  },
  /* Escucha al instante los cambios de una tabla (GPS en vivo). Devuelve la función para dejar de escuchar. */
  listenTable(table, filter, cb) {
    const ch = sb.channel('t' + (++nCh) + '-' + Date.now())
      .on('postgres_changes', { event: '*', schema: 'public', table, filter }, pl => { if (pl.new) cb(pl.new); })
      .subscribe();
    return () => { try { sb.removeChannel(ch); } catch (e) { } };
  },
  async rpc(name, args) { const { data, error } = await sb.rpc(name, args || {}); if (error) throw err(error); return data; }
};

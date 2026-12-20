#!/usr/bin/env python3
"""Fetch status for tracked flights from AeroDataBox (API.market) and write airport-status/flights.json.
Usage: flights.py            refresh tracked flights
       flights.py edit TITLE add/remove a tracked flight from an issue title
"""
import json, os, re, sys, urllib.request, urllib.parse, urllib.error, datetime as dt

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP = os.path.join(ROOT, 'airport-status')
TRACK = os.path.join(APP, 'tracked.json')
OUT = os.path.join(APP, 'flights.json')
RQ = os.path.join(APP, 'routes_req.json')
ROUT = os.path.join(APP, 'routes.json')
KEY = os.environ.get('AERODATABOX_API_KEY', '')
BASE = 'https://prod.api.market/api/v1/aedbx/aerodatabox'
MAX_UNITS = int(os.environ.get('MAX_UNITS', '380'))   # stop before the plan's unit limit
units = 0
CHAIN = int(os.environ.get('CHAIN_DEPTH', '2'))   # earlier flights of the same plane to follow
MAX_LEGS = 3
ICAO = {'UA': 'UAL', 'DL': 'DAL', 'AA': 'AAL', 'WN': 'SWA', 'B6': 'JBU', 'AS': 'ASA', 'NK': 'NKS', 'F9': 'FFT',
        'G4': 'AAY', 'HA': 'HAL', 'SY': 'SCX', 'AC': 'ACA', 'BA': 'BAW', 'LH': 'DLH', 'AF': 'AFR', 'KL': 'KLM',
        'EK': 'UAE', 'QR': 'QTR', 'NZ': 'ANZ', 'AM': 'AMX', 'AV': 'AVA'}
calls = 0


def now():
    return dt.datetime.now(dt.timezone.utc)


def load(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return default


def save(path, data):
    with open(path, 'w') as f:
        json.dump(data, f, indent=1, sort_keys=True)


def api(path, params=None):
    global calls, units
    if units + 2 > MAX_UNITS:
        raise RuntimeError('cap')
    url = BASE + path + ('?' + urllib.parse.urlencode(params) if params else '')
    req = urllib.request.Request(url, headers={'x-api-market-key': KEY, 'Accept': 'application/json'})
    calls += 1
    units += 2
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            body = r.read()
            return json.loads(body) if body.strip() else []
    except urllib.error.HTTPError as e:
        if e.code in (204, 404):
            return []
        raise


def iso(tobj):
    """AeroDataBox time {'utc': '2026-12-20 20:55Z'} -> '2026-12-20T20:55:00Z'"""
    u = (tobj or {}).get('utc')
    if not u:
        return None
    u = u.strip().replace(' ', 'T')
    if u.endswith('Z') and len(u) == 17:
        u = u[:-1] + ':00Z'
    return u


def slim(f):
    dep, arr = f.get('departure') or {}, f.get('arrival') or {}
    st = (f.get('status') or '').replace(' ', '')
    out_s, in_s = iso(dep.get('scheduledTime')), iso(arr.get('scheduledTime'))
    out_r = iso(dep.get('runwayTime')) or iso(dep.get('revisedTime'))
    in_r = iso(arr.get('runwayTime')) or iso(arr.get('revisedTime'))
    gone = st in ('Departed', 'EnRoute', 'Approaching', 'Arrived', 'Diverted')
    delay = None
    a, b = parse_time(out_s or ''), parse_time(iso(dep.get('revisedTime')) or '')
    if a and b:
        delay = int((b - a).total_seconds())
    ac = f.get('aircraft') or {}
    return {
        'id': None, 'ident': (f.get('number') or '').replace(' ', ''), 'status': f.get('status'),
        'cancelled': st in ('Canceled', 'CanceledUncertain'), 'diverted': st == 'Diverted',
        'from': (dep.get('airport') or {}).get('iata'), 'to': (arr.get('airport') or {}).get('iata'),
        'out_s': out_s, 'out_e': None if gone else iso(dep.get('revisedTime')), 'out_a': (out_r or out_s) if gone else None,
        'in_s': in_s, 'in_e': None if st == 'Arrived' else iso(arr.get('revisedTime')), 'in_a': (in_r or in_s) if st == 'Arrived' else None,
        'gate_o': dep.get('gate'), 'gate_d': arr.get('gate'),
        'term_o': dep.get('terminal'), 'term_d': arr.get('terminal'),
        'dep_delay': delay, 'arr_delay': None,
        'reg': ac.get('reg'), 'type': ac.get('model'), 'progress': None, 'inbound': None, 'operator': None,
    }


def parse_time(s):
    try:
        return dt.datetime.fromisoformat(s.replace('Z', '+00:00'))
    except Exception:
        return None


def finished(entry):
    """True when every leg landed more than 3 hours ago: no more API calls needed."""
    legs = entry.get('legs') or []
    if not legs:
        return False
    for l in legs:
        t = parse_time(l.get('in_a') or '')
        if l.get('cancelled'):
            continue
        if not t or now() - t < dt.timedelta(hours=3):
            return False
    return True


def due(prev):
    """Spend units only when it matters: every 30 min near the flight, every 6 h before that."""
    if not prev or prev.get('error') or not prev.get('checked'):
        return True
    age = now() - parse_time(prev['checked'])
    legs = prev.get('legs') or []
    if not legs:
        return age > dt.timedelta(hours=3)
    first = min((parse_time(l.get('out_e') or l.get('out_s') or '') for l in legs if l.get('out_s')), default=None)
    near = first is not None and now() > first - dt.timedelta(hours=3)
    return age > (dt.timedelta(minutes=30) if near else dt.timedelta(hours=6))


def process(t, prev):
    data = api('/flights/number/%s%s/%s' % (t['c'], t['n'], t['date']), {'dateLocalRole': 'Both'})
    allf = [slim(f) for f in (data if isinstance(data, list) else []) if not f.get('isCargo')]
    allf = [l for l in allf if l['out_s']]
    legs = [l for l in allf if (not t.get('o') or l['from'] == t['o']) and (not t.get('d') or l['to'] == t['d'])] or allf
    legs.sort(key=lambda l: l['out_s'] or '')
    legs = legs[:MAX_LEGS]
    old = {(l.get('from'), l.get('to')): l for l in ((prev or {}).get('legs') or [])}
    for l in legs:
        o = old.get((l['from'], l['to'])) or {}
        l['chain'] = o.get('chain') or []
        l['chain_checked'] = o.get('chain_checked')
        if not l['reg']:
            l['reg'] = o.get('reg')
        cc = parse_time(l.get('chain_checked') or '')
        start = parse_time(l['out_s'])
        soon = start and now() > start - dt.timedelta(hours=6)
        if l['reg'] and soon and (not cc or now() - cc > dt.timedelta(hours=1)) and not l.get('out_a'):
            try:
                r = api('/flights/reg/%s/%s' % (l['reg'].replace(' ', ''), t['date']), {'dateLocalRole': 'Both'})
                prior = [slim(x) for x in (r if isinstance(r, list) else [])]
                prior = [x for x in prior if x['out_s'] and x['out_s'] < l['out_s']]
                prior.sort(key=lambda x: x['out_s'], reverse=True)
                l['chain'] = prior[:CHAIN]
                l['chain_checked'] = now().strftime('%Y-%m-%dT%H:%M:%SZ')
            except Exception:
                pass
    return {'legs': legs, 'checked': now().strftime('%Y-%m-%dT%H:%M:%SZ')}


def icao(c):
    c = c.upper()
    return 'K' + c if len(c) == 3 and c.isalpha() else c


def fids(code, start, end):
    """Departures board for one airport between two local times (max 12 h per call, 2 units)."""
    return api('/flights/airports/iata/%s/%s/%s' % (code, start, end),
               {'direction': 'Departure', 'withLeg': 'true', 'withCancelled': 'true',
                'withCodeshared': 'false', 'withCargo': 'false', 'withPrivate': 'false'})


def slim_fids(x, origin):
    dep = x.get('departure') or {}
    arr = x.get('arrival') or {}
    mv = x.get('movement') or {}
    if not dep and mv:            # short form: movement = the other airport + local times here
        dep = {k: v for k, v in mv.items() if k != 'airport'}
        arr = {'airport': mv.get('airport')}
    f = dict(x)
    f['departure'] = dict(dep, airport=dep.get('airport') or {'iata': origin})
    f['arrival'] = arr
    return slim(f)


def do_routes():
    reqs = load(RQ, [])
    today = now().strftime('%Y-%m-%d')
    keep = (now() - dt.timedelta(days=1)).strftime('%Y-%m-%d')
    reqs = [r for r in reqs if r['date'] >= keep]
    save(RQ, reqs)
    old = load(ROUT, {}).get('routes', {})
    out = {}
    stamp = lambda: now().strftime('%Y-%m-%dT%H:%M:%SZ')
    for r in reqs:
        key = f"{r['o']}-{r['d']}_{r['date']}"
        prev = old.get(key)
        t = parse_time((prev or {}).get('checked') or '')
        # a day's list costs 4 units: refresh every 2 h on the day itself, otherwise keep what we have
        fresh = t and (now() - t < dt.timedelta(hours=2) or r['date'] != today)
        if prev and not prev.get('error') and fresh:
            out[key] = prev
            continue
        if not KEY:
            out[key] = {'error': 'No AeroDataBox key set'}
            continue
        try:
            rows = []
            for a, b in (('00:00', '11:59'), ('12:00', '23:59')):
                data = fids(r['o'], r['date'] + 'T' + a, r['date'] + 'T' + b)
                rows += (data.get('departures') or []) if isinstance(data, dict) else []
            fl, seen = [], set()
            for x in rows:
                y = slim_fids(x, r['o'])
                if y['to'] != r['d'] or not y['ident'] or y['ident'] in seen:
                    continue
                seen.add(y['ident'])
                fl.append(y)
            fl.sort(key=lambda y: y['out_s'] or y['out_e'] or '')
            out[key] = {'flights': fl, 'checked': stamp()}
        except urllib.error.HTTPError as e:
            out[key] = prev if prev and not prev.get('error') else {'error': f'AeroDataBox error {e.code}', 'checked': stamp()}
        except RuntimeError:
            out[key] = prev or {'error': 'Monthly lookup limit reached'}
        except Exception as e:
            out[key] = {'error': 'Search failed: ' + type(e).__name__}
    save(ROUT, {'updated': stamp(), 'routes': out})


def fetch_outlook():
    """Save the FAA operations plan (planned and possible programs) for the app's FAA outlook."""
    for name, url in (('opsplan.json', 'https://nasstatus.faa.gov/api/operations-plan'),):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json'})
            with urllib.request.urlopen(req, timeout=30) as r:
                body = r.read()
            json.loads(body)
            with open(os.path.join(APP, name), 'wb') as f:
                f.write(body)
            print('saved', name, len(body))
        except Exception as e:
            print('outlook fetch failed:', name, type(e).__name__, e)


def edit(title):
    m = re.match(r'^route ([A-Z]{3}) ([A-Z]{3}) (\d{4}-\d{2}-\d{2})$', title.strip())
    if m:
        o, d, date = m.groups()
        reqs = [x for x in load(RQ, []) if (x['o'], x['d'], x['date']) != (o, d, date)]
        reqs.append({'o': o, 'd': d, 'date': date})
        save(RQ, reqs)
        print('route', o, d, date)
        return
    m = re.match(r'^(track|untrack) ([A-Z0-9]{2}) (\d{1,4}) (\d{4}-\d{2}-\d{2})(?: ([A-Z]{3}) ([A-Z]{3}))?$', title.strip())
    if not m:
        print('Ignored title:', title)
        return
    act, c, n, date, o, d = m.groups()
    tracked = load(TRACK, [])
    key = lambda x: (x['c'], x['n'], x['date'])
    tracked = [x for x in tracked if key(x) != (c, n, date)]
    if act == 'track':
        tracked.append({'c': c, 'n': n, 'date': date, 'o': o or '', 'd': d or ''})
    save(TRACK, tracked)
    print(act, c, n, date)


def main():
    fetch_outlook()
    tracked = load(TRACK, [])
    keep = (now() - dt.timedelta(days=1)).strftime('%Y-%m-%d')
    tracked = [t for t in tracked if t['date'] >= keep]
    save(TRACK, tracked)
    global units
    prevfile = load(OUT, {})
    old = prevfile.get('flights', {})
    month = now().strftime('%Y-%m')
    units = prevfile.get('units', 0) if prevfile.get('month') == month else 0
    out = {}
    for t in tracked:
        key = f"{t['c']}{t['n']}_{t['date']}"
        if key in old and (finished(old[key]) or not due(old[key])):
            out[key] = old[key]
            continue
        if not KEY:
            out[key] = {'error': 'No AeroDataBox key set'}
            continue
        try:
            out[key] = process(t, old.get(key))
        except urllib.error.HTTPError as e:
            out[key] = {'error': f'AeroDataBox error {e.code}', 'checked': now().strftime('%Y-%m-%dT%H:%M:%SZ')}
        except RuntimeError:
            out[key] = old.get(key) or {'error': 'Monthly lookup limit reached'}
        except Exception as e:
            out[key] = {'error': 'Lookup failed: ' + type(e).__name__}
    do_routes()
    save(OUT, {'updated': now().strftime('%Y-%m-%dT%H:%M:%SZ'), 'month': month, 'units': units, 'flights': out})
    print('flights:', len(out), 'api calls:', calls, 'units used this month:', units)


if __name__ == '__main__':
    if len(sys.argv) >= 3 and sys.argv[1] == 'edit':
        edit(' '.join(sys.argv[2:]))
    else:
        main()

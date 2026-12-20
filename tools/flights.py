#!/usr/bin/env python3
"""Fetch status for tracked flights from FlightAware AeroAPI and write airport-status/flights.json.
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
KEY = os.environ.get('FLIGHTAWARE_API_KEY', '')
BASE = 'https://aeroapi.flightaware.com/aeroapi'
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
    global calls
    url = BASE + path + ('?' + urllib.parse.urlencode(params) if params else '')
    req = urllib.request.Request(url, headers={'x-apikey': KEY, 'Accept': 'application/json'})
    calls += 1
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def slim(f):
    o, d = f.get('origin') or {}, f.get('destination') or {}
    g = lambda k: f.get(k) or None
    return {
        'id': g('fa_flight_id'), 'ident': g('ident_iata') or g('ident'), 'status': g('status'),
        'cancelled': bool(f.get('cancelled')), 'diverted': bool(f.get('diverted')),
        'from': o.get('code_iata') or o.get('code'), 'to': d.get('code_iata') or d.get('code'),
        'out_s': g('scheduled_out'), 'out_e': g('estimated_out'), 'out_a': g('actual_out'),
        'in_s': g('scheduled_in'), 'in_e': g('estimated_in'), 'in_a': g('actual_in'),
        'gate_o': g('gate_origin'), 'gate_d': g('gate_destination'),
        'term_o': g('terminal_origin'), 'term_d': g('terminal_destination'),
        'dep_delay': f.get('departure_delay'), 'arr_delay': f.get('arrival_delay'),
        'reg': g('registration'), 'type': g('aircraft_type'), 'progress': f.get('progress_percent'),
        'inbound': g('inbound_fa_flight_id'), 'operator': g('operator_iata') or g('operator'),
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


def process(t):
    ident = ICAO.get(t['c'], t['c']) + t['n']
    day = dt.datetime.strptime(t['date'], '%Y-%m-%d').replace(tzinfo=dt.timezone.utc)
    start = day + dt.timedelta(hours=5)       # about midnight US Eastern
    end = start + dt.timedelta(hours=24)
    fmt = lambda x: x.strftime('%Y-%m-%dT%H:%M:%SZ')
    data = api('/flights/' + ident, {'start': fmt(start), 'end': fmt(end)})
    legs = [slim(f) for f in data.get('flights', []) if f.get('scheduled_out')]
    if t.get('o'):
        legs = [l for l in legs if l['from'] == t['o']]
    if t.get('d'):
        legs = [l for l in legs if l['to'] == t['d']]
    legs.sort(key=lambda l: l['out_s'] or '')
    legs = legs[:MAX_LEGS]
    for l in legs:
        chain, nxt = [], l.get('inbound')
        for _ in range(CHAIN):
            if not nxt:
                break
            try:
                r = api('/flights/' + nxt)
                fl = (r.get('flights') or [None])[0]
            except Exception:
                break
            if not fl:
                break
            s = slim(fl)
            chain.append(s)
            nxt = s.get('inbound')
        l['chain'] = chain
    return {'legs': legs, 'checked': now().strftime('%Y-%m-%dT%H:%M:%SZ')}


def icao(c):
    c = c.upper()
    return 'K' + c if len(c) == 3 and c.isalpha() else c


def do_routes():
    reqs = load(RQ, [])
    keep = (now() - dt.timedelta(days=1)).strftime('%Y-%m-%d')
    reqs = [r for r in reqs if r['date'] >= keep]
    save(RQ, reqs)
    old = load(ROUT, {}).get('routes', {})
    out = {}
    for r in reqs:
        key = f"{r['o']}-{r['d']}_{r['date']}"
        prev = old.get(key)
        # refresh at most every 20 minutes
        if prev and prev.get('checked') and (now() - parse_time(prev['checked'])) < dt.timedelta(minutes=20):
            out[key] = prev
            continue
        if not KEY:
            out[key] = {'error': 'No FlightAware key set'}
            continue
        day = dt.datetime.strptime(r['date'], '%Y-%m-%d').replace(tzinfo=dt.timezone.utc)
        start = day + dt.timedelta(hours=5)
        end = start + dt.timedelta(hours=24)
        fmt = lambda x: x.strftime('%Y-%m-%dT%H:%M:%SZ')
        try:
            data = api('/airports/%s/flights/to/%s' % (icao(r['o']), icao(r['d'])),
                       {'type': 'Airline', 'start': fmt(start), 'end': fmt(end), 'max_pages': 1})
            fl = []
            for f in data.get('flights', []):
                x = slim(f)
                if x['ident'] and (x['out_s'] or x['out_e']):
                    fl.append(x)
            fl.sort(key=lambda x: x['out_s'] or x['out_e'] or '')
            out[key] = {'flights': fl, 'checked': now().strftime('%Y-%m-%dT%H:%M:%SZ')}
        except urllib.error.HTTPError as e:
            out[key] = {'error': f'FlightAware error {e.code}', 'checked': now().strftime('%Y-%m-%dT%H:%M:%SZ')}
        except Exception as e:
            out[key] = {'error': 'Search failed: ' + type(e).__name__}
    save(ROUT, {'updated': now().strftime('%Y-%m-%dT%H:%M:%SZ'), 'routes': out})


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
    tracked = load(TRACK, [])
    keep = (now() - dt.timedelta(days=1)).strftime('%Y-%m-%d')
    tracked = [t for t in tracked if t['date'] >= keep]
    save(TRACK, tracked)
    old = load(OUT, {}).get('flights', {})
    out = {}
    for t in tracked:
        key = f"{t['c']}{t['n']}_{t['date']}"
        if key in old and finished(old[key]):
            out[key] = old[key]
            continue
        if not KEY:
            out[key] = {'error': 'No FlightAware key set'}
            continue
        try:
            out[key] = process(t)
        except urllib.error.HTTPError as e:
            out[key] = {'error': f'FlightAware error {e.code}', 'checked': now().strftime('%Y-%m-%dT%H:%M:%SZ')}
        except Exception as e:
            out[key] = {'error': 'Lookup failed: ' + type(e).__name__}
    save(OUT, {'updated': now().strftime('%Y-%m-%dT%H:%M:%SZ'), 'calls': calls, 'flights': out})
    do_routes()
    print('flights:', len(out), 'api calls:', calls)


if __name__ == '__main__':
    if len(sys.argv) >= 3 and sys.argv[1] == 'edit':
        edit(' '.join(sys.argv[2:]))
    else:
        main()

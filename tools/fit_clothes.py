"""Fit the climber's clothes: turns the raw MPFB export into the game asset.

Run: python3 tools/fit_clothes.py tools/climber_raw.glb assets/character/climber.glb   (needs numpy, scipy)

- refines the low-poly trousers, lengthens the tee into an untucked hem, and adds a fitted chalk-bag belt
- keeps every garment outside the body, and gives it the body's own (smoothed) skin weights so they bend together
- deletes the skin hidden under the clothes, so it cannot poke through in any pose
"""
import json, struct, sys
import numpy as np
from scipy.spatial import cKDTree

HEM_Y, BELT_Y, BELT_HALF = 0.965, 1.0, 0.010  # metres, model space
AXIS_Z = 0.02                                   # torso axis (x = 0)
DTYPES = {5126: 'f4', 5123: 'u2', 5125: 'u4', 5121: 'u1'}
WIDTH = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}

data = open(sys.argv[1], 'rb').read()
jlen = struct.unpack('<I', data[12:16])[0]
g, blob = json.loads(data[20:20 + jlen]), data[28 + jlen:]


def read(i):
    a = g['accessors'][i]; v = g['bufferViews'][a['bufferView']]
    n = WIDTH[a['type']]
    return np.frombuffer(blob, DTYPES[a['componentType']], a['count'] * n,
                         v.get('byteOffset', 0) + a.get('byteOffset', 0)).reshape(-1, n)


def load(name):
    p = next(m for m in g['meshes'] if m['name'] == name)['primitives'][0]
    at = p['attributes']
    return dict(prim=p, P=read(at['POSITION']).astype(float), N=read(at['NORMAL']).astype(float),
                UV=read(at['TEXCOORD_0']).astype(float), J=read(at['JOINTS_0']).astype(int),
                W=read(at['WEIGHTS_0']).astype(float), F=read(p['indices']).reshape(-1, 3).astype(int))


def weld(P):
    """Index of the unique position each vertex shares (UV seams split vertices)."""
    _, first, inv = np.unique(np.round(P, 5), axis=0, return_index=True, return_inverse=True)
    return first, inv.reshape(-1)


def normals(P, F):
    first, w = weld(P)
    fn = np.cross(P[F[:, 1]] - P[F[:, 0]], P[F[:, 2]] - P[F[:, 0]])
    acc = np.zeros((len(first), 3))
    for k in range(3): np.add.at(acc, w[F[:, k]], fn)
    n = acc[w]
    return n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)


def boundary_edges(P, F):
    """Open edges (vertex index pairs, in face winding order)."""
    _, w = weld(P)
    e = np.concatenate([F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]])
    _, inv, cnt = np.unique(np.sort(w[e], axis=1), axis=0, return_inverse=True, return_counts=True)
    return e[cnt[inv.reshape(-1)] == 1]


def subdivide(P, UV, F):
    e = np.sort(np.concatenate([F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]]), axis=1)
    u, inv = np.unique(e, axis=0, return_inverse=True)
    ab, bc, ca = (inv.reshape(-1) + len(P)).reshape(3, -1)
    a, b, c = F.T
    F2 = np.concatenate([np.c_[a, ab, ca], np.c_[ab, b, bc], np.c_[ca, bc, c], np.c_[ab, bc, ca]])
    return np.r_[P, P[u].mean(1)], np.r_[UV, UV[u].mean(1)], F2


def smooth(P, F, steps):
    """Laplacian smoothing of interior vertices; open edges stay put."""
    first, w = weld(P)
    Q, wf = P[first].copy(), w[F]
    e = np.unique(np.sort(np.concatenate([wf[:, [0, 1]], wf[:, [1, 2]], wf[:, [2, 0]]]), axis=1), axis=0)
    fixed = np.zeros(len(Q), bool); fixed[w[boundary_edges(P, F)].ravel()] = True
    deg = np.bincount(e.ravel(), minlength=len(Q))[:, None]
    for _ in range(steps):
        s = np.zeros_like(Q)
        np.add.at(s, e[:, 0], Q[e[:, 1]]); np.add.at(s, e[:, 1], Q[e[:, 0]])
        Q = np.where(fixed[:, None], Q, 0.5 * Q + 0.5 * s / np.maximum(deg, 1))
    return Q[w]


def surface(P, F, n=7):
    """Dense point samples over the triangles."""
    bc = np.array([(i, j, n - i - j) for i in range(n + 1) for j in range(n + 1 - i)]) / n
    return np.einsum('sk,fkd->fsd', bc, P[F]).reshape(-1, 3)


body, pants, shirt, shoes = (load(n) for n in ('base', 'cargo_pants', 't_shirt_basic_tucked', 'mj_shoes'))
NJ = body['J'].max() + 1
body_tree = cKDTree(body['P'])
dense = np.zeros((len(body['P']), NJ))
for k in range(4): np.add.at(dense, (np.arange(len(dense)), body['J'][:, k]), body['W'][:, k])


def skin(P, k=16):
    """Skin weights blended from the nearest body vertices."""
    d, i = body_tree.query(P, k=k)
    w = 1 / (d + 0.01) ** 2
    full = np.einsum('vk,vkj->vj', w / w.sum(1, keepdims=True), dense[i])
    J = np.argsort(-full, axis=1)[:, :4]
    W = np.take_along_axis(full, J, 1)
    return J, W / W.sum(1, keepdims=True)


def push_out(P, gap):
    """Move vertices so they sit at least `gap` outside the body surface."""
    for _ in range(3):
        _, i = body_tree.query(P, k=6)
        n = body['N'][i].mean(1); n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-9)
        h = np.einsum('vkd,vd->vk', P[:, None] - body['P'][i], n).mean(1)
        P = P + n * np.maximum(gap - h, 0)[:, None]
    return P


# ---- Trousers ----
P, UV, F = pants['P'], pants['UV'], pants['F']
for _ in range(2): P, UV, F = subdivide(P, UV, F)
pants.update(P=push_out(smooth(P, F, 4), 0.008), UV=UV, F=F)

# ---- Tee: pull the bottom edge down over the waistband ----
P, UV, F = shirt['P'], shirt['UV'], shirt['F']
P = push_out(P, 0.010)
under = np.r_[surface(body['P'], body['F'], 3), surface(pants['P'], pants['F'], 3)]
under = under[(np.abs(under[:, 0]) < 0.24) & (under[:, 1] > HEM_Y - 0.05) & (under[:, 1] < 1.2)]


def girth(theta, y, pad):
    """Radius that clears body and trousers in direction theta at height y."""
    th = np.arctan2(under[:, 0], under[:, 2] - AXIS_Z); r = np.hypot(under[:, 0], under[:, 2] - AXIS_Z)
    near = np.abs(under[:, 1] - y) < 0.012
    grid = np.linspace(-np.pi, np.pi, 73)[:-1]
    d = np.abs((th[near][None] - grid[:, None] + np.pi) % (2 * np.pi) - np.pi)
    R = np.where(d < 0.09, r[near][None], 0).max(1)
    R = np.maximum(R, (np.roll(R, 1) + R + np.roll(R, -1)) / 3)
    return np.interp(theta, np.r_[grid, np.pi], np.r_[R, R[0]]) + pad


edges = boundary_edges(P, F)
hem = edges[(P[edges][:, :, 1] < 1.12).all(1)]
print('tee hem edges', len(hem), 'y', P[hem][:, :, 1].min().round(3), P[hem][:, :, 1].max().round(3))
ids, inv = np.unique(hem, return_inverse=True); inv = inv.reshape(-1, 2)
top = P[ids]; theta = np.arctan2(top[:, 0], top[:, 2] - AXIS_Z); r0 = np.hypot(top[:, 0], top[:, 2] - AXIS_Z)
ROWS, prev = 9, ids
for k in range(1, ROWS + 1):
    t = k / ROWS
    y = top[:, 1] * (1 - t) + HEM_Y * t
    fit = np.array([girth(a, b, 0.013) for a, b in zip(theta, y)])
    r = np.maximum(fit, r0 * (1 - t) + fit * t)
    row = np.c_[np.sin(theta) * r, y, AXIS_Z + np.cos(theta) * r]
    new = np.arange(len(ids)) + len(P)
    P, UV = np.r_[P, row], np.r_[UV, UV[ids]]
    a, b = inv.T
    F = np.r_[F, np.c_[prev[b], prev[a], new[a]], np.c_[prev[b], new[a], new[b]]]
    prev = new
shirt.update(P=smooth(P, F, 2), UV=UV, F=F)

# ---- Belt: a flat webbing loop around the outside of the tee ----
under = surface(shirt['P'], shirt['F'], 5)
under = under[np.abs(under[:, 0]) < 0.24]
th = np.linspace(-np.pi, np.pi, 65)
R = girth(th, BELT_Y, 0.0)
prof = [(0.0, -BELT_HALF), (0.006, -BELT_HALF), (0.006, BELT_HALF), (0.0, BELT_HALF)]
P = np.concatenate([np.c_[np.sin(th) * (R + o), np.full(65, BELT_Y + dy), AXIS_Z + np.cos(th) * (R + o)] for o, dy in prof])
F = []
for s in range(3):
    a = np.arange(64) + 65 * s; b = a + 65
    F += [np.c_[a, a + 1, b + 1], np.c_[a, b + 1, b]]
belt = dict(P=P, UV=np.zeros((len(P), 2)), F=np.concatenate(F))
back = R[0]
print('belt back z', round(AXIS_Z - back - 0.006, 4))

for m in (pants, shirt, belt):
    m['J'], m['W'] = skin(m['P']); m['N'] = normals(m['P'], m['F'])

# ---- Remove skin under the clothes (keep a margin inside every opening) ----
hidden = np.zeros(len(body['P']), bool)
for m, reach, margin in ((pants, 0.07, 0.02), (shirt, 0.06, 0.02)):
    d, _ = cKDTree(surface(m['P'], m['F'], 5)).query(body['P'])
    e = m['P'][boundary_edges(m['P'], m['F'])]
    rim = np.concatenate([e[:, 0] * (1 - t) + e[:, 1] * t for t in np.linspace(0, 1, 6)])
    dr, _ = cKDTree(rim).query(body['P'])
    # Skin beyond an opening is nearest to the rim itself (dr == d), so compare the distance along the surface.
    hidden |= (d < reach) & (np.sqrt(np.maximum(dr**2 - d**2, 0)) > margin)
# The waistband opening is itself under the tee, so nothing there needs to stay.
hidden |= (np.abs(body['P'][:, 0]) < 0.24) & (body['P'][:, 1] > HEM_Y + 0.02) & (body['P'][:, 1] < 1.10)
keep = ~hidden[body['F']].all(1)
print('skin triangles', len(keep), '->', keep.sum())
used, F = np.unique(body['F'][keep], return_inverse=True)
for k in ('P', 'N', 'UV', 'J', 'W'): body[k] = body[k][used]
body['F'] = F.reshape(-1, 3)

# ---- Write back ----
fabric = next(m for m in g['materials'] if 't-shirt' in m['name'])
fabric.pop('normalTexture', None)  # the asset's "normal" is a greyscale bump map, which breaks the lighting
g['materials'].append({'name': 'climber.belt', 'doubleSided': True,
                       'pbrMetallicRoughness': {'baseColorFactor': [0.05, 0.06, 0.05, 1], 'metallicFactor': 0, 'roughnessFactor': 0.9}})
belt['prim'] = {'attributes': {}, 'material': len(g['materials']) - 1}
g['meshes'].append({'name': 'belt', 'primitives': [belt['prim']]})
tee = next(n for n in g['nodes'] if 't-shirt' in n['name'])
g['nodes'].append({'name': 'climber.belt', 'mesh': len(g['meshes']) - 1, 'skin': tee['skin']})
parent = next((n for n in g['nodes'] if g['nodes'].index(tee) in n.get('children', [])), None)
(parent['children'] if parent else g['scenes'][0]['nodes']).append(len(g['nodes']) - 1)

rebuilt = {}
def put(arr, ctype, kind, bounds=False):
    a = {'componentType': ctype, 'count': len(arr), 'type': kind}
    arr = np.ascontiguousarray(arr, DTYPES[ctype])
    if bounds: a.update(min=arr.min(0).tolist(), max=arr.max(0).tolist())
    g['accessors'].append(a); rebuilt[len(g['accessors']) - 1] = arr.tobytes()
    return len(g['accessors']) - 1
for m in (body, pants, shirt, belt):
    m['prim']['attributes'] = {'POSITION': put(m['P'], 5126, 'VEC3', True), 'NORMAL': put(m['N'], 5126, 'VEC3'),
                               'TEXCOORD_0': put(m['UV'], 5126, 'VEC2'), 'JOINTS_0': put(m['J'], 5123, 'VEC4'),
                               'WEIGHTS_0': put(m['W'], 5126, 'VEC4')}
    m['prim']['indices'] = put(m['F'].reshape(-1, 1), 5125, 'SCALAR')

# Repack: only the accessors and images still in use.
accs, views, out, remap = [], [], bytearray(), {}
def view(b):
    out.extend(b'\0' * (-len(out) % 4)); views.append({'buffer': 0, 'byteOffset': len(out), 'byteLength': len(b)}); out.extend(b)
    return len(views) - 1
def move(i):
    if i not in remap:
        a = dict(g['accessors'][i]); raw = rebuilt[i] if i in rebuilt else read(i).tobytes()
        a.pop('byteOffset', None); a['bufferView'] = view(raw); accs.append(a); remap[i] = len(accs) - 1
    return remap[i]
for m in g['meshes']:
    for p in m['primitives']:
        p['attributes'] = {k: move(i) for k, i in p['attributes'].items()}; p['indices'] = move(p['indices'])
for s in g['skins']: s['inverseBindMatrices'] = move(s['inverseBindMatrices'])
for im in g['images']:
    v = g['bufferViews'][im['bufferView']]; o = v.get('byteOffset', 0); im['bufferView'] = view(blob[o:o + v['byteLength']])
out.extend(b'\0' * (-len(out) % 4))
g.update(accessors=accs, bufferViews=views, buffers=[{'byteLength': len(out)}])
js = json.dumps(g, separators=(',', ':')).encode(); js += b' ' * (-len(js) % 4)
with open(sys.argv[2], 'wb') as f:
    f.write(struct.pack('<4sII', b'glTF', 2, 28 + len(js) + len(out)) + struct.pack('<I4s', len(js), b'JSON') + js
            + struct.pack('<I4s', len(out), b'BIN\0') + out)
print('wrote', sys.argv[2], 28 + len(js) + len(out))

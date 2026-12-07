import numpy as np
def interior(m, r):
    """pixels of m at least r px (chessboard) from outside, via repeated 3x3 erosion"""
    e = m.copy()
    for _ in range(r):
        p = np.pad(e, 1)
        e = p[1:-1,1:-1] & p[:-2,1:-1] & p[2:,1:-1] & p[1:-1,:-2] & p[1:-1,2:]
    return e

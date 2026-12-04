"""
Sanity-check the clear-cut vs dry-wood split produced by build_site_data.py.

1. Zone A control (always): logging is not allowed in zone A, so patches there should come
   out mostly as dieback (windthrow can look like a cut). A high clear-cut share in zone A
   means the thresholds are too lenient.
2. Labelled check (optional): a GeoJSON with a `type_label` column (clearcut / dieback),
   e.g. drawn by eye from the false-colour imagery on the site. Prints a confusion table
   and the effect of the `margin` setting.

Usage
  python scripts/eval_disturbance_type.py [labels.geojson]
"""
from __future__ import annotations

import sys
from pathlib import Path

import geopandas as gpd
import pandas as pd

sys.path.insert(0, str(Path(__file__).parent))
from build_site_data import OUT, TYPE_CFG, UTM, classify_type  # noqa: E402


def load() -> gpd.GeoDataFrame:
    files = sorted(OUT.glob("disturbance_*.geojson"))
    gdf = pd.concat([gpd.read_file(p) for p in files], ignore_index=True)
    return gpd.GeoDataFrame(gdf, geometry="geometry", crs="EPSG:4326")


def zone_table(gdf: gpd.GeoDataFrame) -> pd.DataFrame:
    t = gdf.pivot_table(index=["year", "zone"], columns="type", values="area_ha",
                        aggfunc="sum", fill_value=0)
    t["clearcut_share"] = t.get("clearcut", 0) / t.sum(axis=1)
    return t.round(2)


def labelled_check(gdf: gpd.GeoDataFrame, path: Path) -> None:
    lab = gpd.read_file(path).to_crs(UTM)[["type_label", "geometry"]]
    pts = gdf.to_crs(UTM).assign(geometry=lambda d: d.representative_point())
    j = gpd.sjoin(pts, lab, predicate="within").dropna(subset=["type_label"])
    print(f"\n{len(j)} polygons matched a label")
    print(pd.crosstab(j.type_label, j.type, margins=True))
    print("\nmargin sweep (accuracy on polygons called clearcut/dieback, share left as mixed):")
    for m in (0.0, 0.1, 0.2, 0.3, 0.4):
        c = classify_type(j, {**TYPE_CFG, "margin": m})
        hard = c[c.type.isin(["clearcut", "dieback"])]
        acc = (hard.type == hard.type_label).mean() if len(hard) else float("nan")
        print(f"  margin {m:.1f}: accuracy {acc:6.1%}, mixed {(c.type == 'mixed').mean():6.1%}")


def main() -> None:
    gdf = load()
    if "type" not in gdf or (gdf["type"] == "unclassified").all():
        sys.exit("No type evidence in docs/data yet: re-run model_multiyear.js and build_site_data.py.")
    print("Area (ha) by year, zone and type:\n")
    print(zone_table(gdf).to_string())
    a = gdf[gdf.zone == "A"]
    share = a.loc[a.type == "clearcut", "area_ha"].sum() / max(a.area_ha.sum(), 1e-9)
    print(f"\nZone A (no logging) clear-cut share: {share:.1%}  ← should be low")
    if len(sys.argv) > 1:
        labelled_check(gdf, Path(sys.argv[1]))


if __name__ == "__main__":
    main()

# Network files

| files | made by | source | licence |
|---|---|---|---|
| maia-1100 to maia-1900 | Maia Chess project, CSSLab, University of Toronto | `maia_weights/` in github.com/CSSLab/maia-chess | GPL-3.0 |
| maia-2200 | CallOn84 | `Nets/Maia 2200/` in github.com/CallOn84/LeelaNets | GPL-3.0 |

Converted with `scripts/models/lc0_to_onnx.py` from the `.pb.gz` files. The weights are the same numbers, rounded to
float16. The value head is left out because the app does not use it.

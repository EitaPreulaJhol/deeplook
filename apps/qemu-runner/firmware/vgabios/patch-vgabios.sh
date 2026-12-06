#!/bin/sh
# Remove as strings SeaBIOS/SeaVGABIOS da VBE e do debug da option ROM.
set -eu
SEABIOS="${1:-/src/seabios}"

sed -i 's/SeaBIOS VBE(C) 2011/Dell Inc. VBE(C) 2011/' "$SEABIOS/vgasrc/vbe.c"
sed -i 's/SeaBIOS Developers/Dell Inc./' "$SEABIOS/vgasrc/vbe.c"
sed -i 's/SeaBIOS VBE Adapter/Dell Inc. VBE Adapter/' "$SEABIOS/vgasrc/vbe.c"
sed -i 's/Start SeaVGABIOS/Start VGA BIOS/' "$SEABIOS/vgasrc/vgainit.c"

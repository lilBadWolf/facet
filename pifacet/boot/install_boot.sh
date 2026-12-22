#!/bin/sh
# The boot screen: the Facet boot box (Plymouth) instead of the console, run on the Pi with sudo.
#   sudo sh install_boot.sh          install and turn on
#   sudo sh install_boot.sh --undo   put the console back (cmdline.txt and config.txt from the backups)
# Changes: installs plymouth + plymouth-label, the "pifacet" theme, a quiet kernel command line
# (boot messages go to tty3, not the screen), disable_splash=1 (no firmware rainbow), and has
# Plymouth leave its last frame up until the face's kiosk takes the screen.
set -e
cd "$(dirname "$0")"
CMD=/boot/firmware/cmdline.txt
CFG=/boot/firmware/config.txt
DROP=/etc/systemd/system/plymouth-quit.service.d

if [ "$1" = "--undo" ]; then
  [ -f $CMD.before-splash ] && cp $CMD.before-splash $CMD
  [ -f $CFG.before-splash ] && cp $CFG.before-splash $CFG
  rm -rf $DROP
  plymouth-set-default-theme -R text 2>/dev/null || true
  systemctl daemon-reload
  echo "Console boot again from the next boot."
  exit 0
fi

apt-get install -y --no-install-recommends plymouth plymouth-label

T=/usr/share/plymouth/themes/pifacet
mkdir -p $T
cp pifacet.plymouth $T/
sed "s/HOSTNAME/$(hostname)/" pifacet.script > $T/pifacet.script
python3 make_images.py $T

[ -f $CMD.before-splash ] || cp $CMD $CMD.before-splash
[ -f $CFG.before-splash ] || cp $CFG $CFG.before-splash
# cmdline.txt is one line: change it in place, word by word
LINE=$(head -1 $CMD | sed 's/console=tty1/console=tty3/')
for w in quiet splash loglevel=3 plymouth.ignore-serial-consoles vt.global_cursor_default=0 logo.nologo; do
  case " $LINE " in *" $w "*) ;; *) LINE="$LINE $w" ;; esac
done
printf '%s\n' "$LINE" > $CMD.new
grep -q 'root=' $CMD.new && mv $CMD.new $CMD      # never write one without the root
grep -q '^disable_splash=1' $CFG || printf '\n# no firmware rainbow before the boot box\ndisable_splash=1\n' >> $CFG

mkdir -p $DROP
cat > $DROP/retain.conf <<'X'
# the last frame (at 30%) stays until the kiosk's page draws the same box and carries on from there
[Service]
ExecStart=
ExecStart=-/usr/bin/plymouth quit --retain-splash
X
systemctl daemon-reload
plymouth-set-default-theme -R pifacet
echo "Boot box installed. cmdline: $(cat $CMD)"

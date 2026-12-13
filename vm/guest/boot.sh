#!/bin/sh
# Kubenoire: the case's cluster in the guest (unkernel, Alpine, aarch64).
#
#   sh /kw/boot.sh fresh             an empty cluster (to build a case from)
#   sh /kw/boot.sh restore <epoch>   the case's cluster from /kw/case/server.tar.gz, with the
#                                    clock set to <epoch> (when it was saved)
#   sh /kw/boot.sh package <out>     (after `fresh` and the backstory) save the cluster: an etcd
#                                    snapshot, restored into a clean server directory, as a tarball
#
# /kw is the host's files: k3s, system-images.tar.zst (the images k3s itself runs), kubectl (the
# wrapper), readlog (the file-read logger), registry (the case's registry), audit-policy.yaml,
# and case/: images.tar (the case's images, an OCI layout the registry serves), registry.json
# (its config: logins), registries.yaml and hosts (containerd pulls everything from it),
# server.tar.gz, k3s.args (extra k3s flags, one line) and home/ (the player's starting files).
# Prints one line per stage; exits non-zero (with the end of k3s's log) if the node is not Ready.
set -eu
MODE=${1:?fresh, restore or package}
DATA=/var/lib/rancher/k3s
LOG=/var/log/k3s.log
EXTRA=$(cat /kw/case/k3s.args 2>/dev/null || true)
# One line: it is pasted into `sh -c` below, where a newline would end the command. The fixed
# token is the game's PKI: k3s encrypts its certificates in etcd with it, so a saved cluster only
# comes back with the token it was saved with. Nothing in the cluster is secret.
ARGS="--token kubenoire-game --node-name kubenoire --prefer-bundled-bin --flannel-backend=host-gw --write-kubeconfig-mode=644 --disable=traefik,servicelb,metrics-server,local-storage,gateway-api-crd --disable-helm-controller --kube-apiserver-arg=audit-policy-file=/etc/kubenoire/audit-policy.yaml --kube-apiserver-arg=audit-log-path=/var/log/kubenoire/audit.log $EXTRA"
real=$DATA/data/current/bin/kubectl
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
# k3s's bundled iptables would pick legacy mode; this kernel has its NAT table in nf_tables.
export IPTABLES_MODE=nft
stage() { echo "kubenoire: $*"; }

if [ "$MODE" = package ]; then
	OUT=${2:?output path}
	k3s etcd-snapshot save --name case --etcd-snapshot-compress >/tmp/save.log 2>&1
	snap=$(ls $DATA/server/db/snapshots/case-* | head -1)
	cp "$snap" /tmp/case-snapshot.zip
	pkill -x k3s-server || pkill -f 'k3s server' || true
	while pgrep -x k3s-server >/dev/null || pgrep -f 'k3s server' >/dev/null; do sleep 1; done
	# A restore compacts etcd to the snapshot's revision: what is left is the cluster, without
	# the history of how it got there.
	# shellcheck disable=SC2086
	k3s server $ARGS --cluster-reset --cluster-reset-restore-path=/tmp/case-snapshot.zip >/tmp/reset.log 2>&1 || {
		tail -n 20 /tmp/reset.log
		exit 1
	}
	rm -rf $DATA/server/db/snapshots $DATA/server/db/etcd-old-* $DATA/server/db/reset-flag
	tar czf "$OUT" -C $DATA server
	exit 0
fi

# No network device in the browser: k3s only needs an interface with a default route.
if ! ip route | grep -q '^default'; then
	ip link add eth0 type dummy
	ip addr add 10.0.2.15/24 dev eth0
	ip link set eth0 up
	ip route add default via 10.0.2.2
fi
hostname cluster

# containerd's overlayfs cannot stack on the root's overlay: the data dir is a tmpfs.
mkdir -p $DATA /var/log/kubenoire /etc/kubenoire
mountpoint -q $DATA || mount -t tmpfs -o mode=755 k3s $DATA
install -m 755 /kw/k3s /usr/local/bin/k3s
install -m 755 /kw/kubectl /usr/local/bin/kubectl
cp /kw/audit-policy.yaml /etc/kubenoire/audit-policy.yaml
mkdir -p $DATA/agent/images
cp /kw/system-images.tar.zst $DATA/agent/images/

# The case's registry: containerd pulls every image from it (registries.yaml); a registry whose
# images need a login is reached under its own name (hosts), so a pull secret's credentials,
# which containerd only sends to the host they are for, reach it.
REG=/var/lib/kubenoire/registry
mkdir -p $REG /etc/rancher/k3s
[ -f /kw/case/images.tar ] && tar xf /kw/case/images.tar -C $REG
[ -f /kw/case/hosts ] && cat /kw/case/hosts >>/etc/hosts
[ -f /kw/case/registries.yaml ] && cp /kw/case/registries.yaml /etc/rancher/k3s/registries.yaml
install -m 755 /kw/registry /usr/local/bin/kubenoire-registry
(setsid /usr/local/bin/kubenoire-registry "$(cat /kw/case/registry.json 2>/dev/null || echo '{}')" \
	</dev/null >/var/log/kubenoire/registry.log 2>&1 &)
: >/var/log/kubenoire/commands.log
: >/var/log/kubenoire/audit.log
: >/var/log/kubenoire/reads.log
chmod 1777 /var/log/kubenoire
chmod 666 /var/log/kubenoire/commands.log /var/log/kubenoire/reads.log

if [ "$MODE" = restore ]; then
	date -u -s "@${2:?epoch}" >/dev/null
	stage "restoring the case's cluster"
	tar xzf /kw/case/server.tar.gz -C $DATA
fi
stage "starting the control plane"
# shellcheck disable=SC2086
(setsid sh -c "exec k3s server --cluster-init $ARGS >>$LOG 2>&1 </dev/null" </dev/null >/dev/null 2>&1 &)

# Normally up in about 20 s. Now and then the API server's watches on etcd stall and it never
# comes up; give up after a minute (the host boots a new machine, see session.ts).
i=0
until [ -x $real ] && $real get --raw /readyz >/dev/null 2>&1; do
	i=$((i + 1)); [ $i -lt 60 ] || { echo "kubenoire: the control plane stalled"; tail -n 30 $LOG; exit 1; }
	sleep 1
done
stage "control plane up"
i=0
# The judge's window on the cluster: the API, and the command and audit logs, over plain HTTP
# on the guest's loopback (the host reaches it with vm.fetch, without starting a process). The
# player has a root shell and may kill it (`pkill kubectl`): it comes back a second later.
(setsid sh -c "while :; do $real proxy --address=127.0.0.1 --port=8001 --www=/var/log/kubenoire --www-prefix=/kubenoire/; sleep 1; done" \
	</dev/null >/var/log/kubectl-proxy.log 2>&1 &)
until $real get node kubenoire --no-headers 2>/dev/null | grep -q ' Ready '; do
	i=$((i + 1)); [ $i -lt 300 ] || { tail -n 30 $LOG; exit 1; }
	sleep 1
done
stage "node ready"

# The player's shell.
mkdir -p /root
[ -d /kw/case/home ] && cp -R /kw/case/home/. /root/
# Last of profile.d, so its prompt wins over the distro's.
cat >/etc/profile.d/zz-kubenoire.sh <<'PROFILE'
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
# The read-log wrappers log only the player's own commands.
export KUBENOIRE_PLAYER=1
export PS1='\[\e[38;5;179m\]detective\[\e[0m\]@\[\e[38;5;137m\]cluster\[\e[0m\]:\w\$ '
alias k=kubectl
cd /root
PROFILE
# The player's file reads are clues (vm/guest/readlog).
for tool in cat head tail less more vi vim; do install -m 755 /kw/readlog /usr/local/bin/$tool; done
stage "ready"

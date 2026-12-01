#!/usr/bin/env bash
# Tests for scripts/aws/market-mode.sh against fake kubectl and aws commands
# that keep cluster state in files. No cluster or AWS account needed.
#   bash scripts/aws/tests/market-mode.test.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="${MARKET_MODE_SCRIPT:-$HERE/../market-mode.sh}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
BIN="$WORK/bin"
mkdir -p "$BIN"

# --- fakes --------------------------------------------------------------------
# State files under $STATE: <kind>.<name>.exists, deployment.<name>.replicas,
# hpa.<name>.min, <kind>.<name>.ann.<key>, nodegroup (min desired max).
cat >"$BIN/kubectl" <<'FAKE'
#!/usr/bin/env bash
set -eu
echo "kubectl $*" >>"$STATE/calls"
[ "$1" = "-n" ] && { ns=$2; shift 2; }
verb=$1; kind=${2:-}; name=${3:-}
case "$kind" in deployment|deployments) kind=deployment ;; hpa|horizontalpodautoscaler) kind=hpa ;; esac
case "$verb" in
  get)
    if [ "$kind" = configmap ]; then printf '%s' "${FAKE_NODE_GROUP:-}"; exit 0; fi
    [ -e "$STATE/$kind.$name.exists" ] || exit 1
    [ "${4:-}" = "-o" ] || exit 0
    expr=${5#jsonpath=}
    case "$expr" in
      "{.spec.replicas}") cat "$STATE/$kind.$name.replicas" ;;
      "{.spec.minReplicas}") cat "$STATE/$kind.$name.min" ;;
      "{.metadata.annotations.moneymaker\\.io/"*)
        key=${expr#"{.metadata.annotations.moneymaker\\.io/"}; key=${key%\}}
        f="$STATE/$kind.$name.ann.$key"; [ -e "$f" ] && cat "$f" ;;
      *) echo "fake kubectl: unknown jsonpath $expr" >&2; exit 2 ;;
    esac ;;
  annotate)
    kv=$4; key=${kv%%=*}; key=${key#moneymaker.io/}
    printf '%s' "${kv#*=}" >"$STATE/$kind.$name.ann.$key" ;;
  patch)
    body=${7:?}; n=$(printf '%s' "$body" | sed -E 's/.*"minReplicas":([0-9]+).*/\1/')
    printf '%s' "$n" >"$STATE/$kind.$name.min" ;;
  scale)
    printf '%s' "${4#--replicas=}" >"$STATE/$kind.$name.replicas" ;;
  *) echo "fake kubectl: unknown verb $verb" >&2; exit 2 ;;
esac
FAKE
cat >"$BIN/aws" <<'FAKE'
#!/usr/bin/env bash
set -eu
echo "aws $*" >>"$STATE/calls"
case "$2" in
  update-kubeconfig) ;;
  describe-nodegroup) tr ' ' '\t' <"$STATE/nodegroup"; echo ;;
  update-nodegroup-config)
    for a in "$@"; do case "$a" in minSize=*)
      IFS=, read -r mn mx ds <<<"$a"
      echo "${mn#minSize=} ${ds#desiredSize=} ${mx#maxSize=}" >"$STATE/nodegroup" ;;
    esac; done ;;
  *) echo "fake aws: unknown $*" >&2; exit 2 ;;
esac
FAKE
chmod +x "$BIN/kubectl" "$BIN/aws"

# --- helpers ------------------------------------------------------------------
PASS=0
FAIL=0
fresh() {
  export STATE="$WORK/state.$RANDOM$RANDOM"
  mkdir -p "$STATE"
  : >"$STATE/calls"
  echo "1 1 6" >"$STATE/nodegroup"
  export FAKE_NODE_GROUP=moneymaker-prod-workers
}
deploy() { # name replicas [hpa_min]
  touch "$STATE/deployment.$1.exists"
  printf '%s' "$2" >"$STATE/deployment.$1.replicas"
  if [ -n "${3:-}" ]; then touch "$STATE/hpa.$1.exists"; printf '%s' "$3" >"$STATE/hpa.$1.min"; fi
}
val() { [ -e "$STATE/$1" ] && cat "$STATE/$1" || printf '<none>'; }
run() { PATH="$BIN:$PATH" AWS_REGION=ap-south-1 CLUSTER_NAME=moneymaker-prod bash "$SCRIPT" "$@" >"$STATE/out" 2>&1; }
check() { # label actual expected
  if [ "$2" = "$3" ]; then PASS=$((PASS + 1)); else
    FAIL=$((FAIL + 1)); echo "  FAIL $CASE: $1: got '$2', want '$3'"; fi
}
case_() { CASE=$1; echo "- $1"; }

# --- cases --------------------------------------------------------------------
case_ "TC-MM-001: close sleeps live trading, reduces shared services, lowers the node floor"
fresh
echo "2 3 6" >"$STATE/nodegroup"
deploy msb-strategy 2 1                # HPA had scaled it to 2
deploy wsdatasplitter-consumer 5 3     # prod floor 3, HPA had scaled it to 5
deploy mongo-express 1                 # no HPA
run close
check "msb-strategy replicas" "$(val deployment.msb-strategy.replicas)" 0
check "wsdatasplitter replicas" "$(val deployment.wsdatasplitter-consumer.replicas)" 1
check "wsdatasplitter HPA min" "$(val hpa.wsdatasplitter-consumer.min)" 1
check "wsdatasplitter HPA min remembered" "$(val hpa.wsdatasplitter-consumer.ann.market-min-replicas)" 3
check "mongo-express replicas" "$(val deployment.mongo-express.replicas)" 0
check "mongo-express remembered" "$(val deployment.mongo-express.ann.market-replicas)" 1
check "node group (min desired max)" "$(val nodegroup)" "1 3 6"

case_ "TC-MM-002: with an HPA the remembered replicas are its floor, not what it scaled to"
check "wsdatasplitter remembered replicas" "$(val deployment.wsdatasplitter-consumer.ann.market-replicas)" 3
check "msb-strategy remembered replicas" "$(val deployment.msb-strategy.ann.market-replicas)" 1

case_ "TC-MM-003: open restores floors and raises the node floor to 2 (m7i.xlarge sizing)"
run open
check "msb-strategy replicas" "$(val deployment.msb-strategy.replicas)" 1
check "wsdatasplitter replicas" "$(val deployment.wsdatasplitter-consumer.replicas)" 3
check "wsdatasplitter HPA min" "$(val hpa.wsdatasplitter-consumer.min)" 3
check "mongo-express replicas" "$(val deployment.mongo-express.replicas)" 1
check "node group (min desired max)" "$(val nodegroup)" "2 3 6"

case_ "TC-MM-004: open raises desired when it is below the new floor"
fresh
run open
check "node group (min desired max)" "$(val nodegroup)" "2 2 6"

case_ "TC-MM-005: closing twice changes nothing the second time"
fresh
deploy order-storer-consumer 3 3
run close
cp "$STATE/calls" "$STATE/calls.first"
: >"$STATE/calls"
run close
check "second run writes" "$(grep -cE ' (annotate|patch|scale|update-nodegroup-config) ' "$STATE/calls" || true)" 0
check "remembered replicas kept" "$(val deployment.order-storer-consumer.ann.market-replicas)" 3
check "remembered HPA min kept" "$(val hpa.order-storer-consumer.ann.market-min-replicas)" 3

case_ "TC-MM-006: missing deployments are skipped, not errors"
fresh
run close
check "exit + log" "$(grep -c 'skip connect-upstox-web-socket (not deployed)' "$STATE/out")" 1

case_ "TC-MM-007: no node group name -> pods still change, node group untouched"
fresh
export FAKE_NODE_GROUP=
deploy msb-strategy 1 1
run close
check "msb-strategy replicas" "$(val deployment.msb-strategy.replicas)" 0
check "update-nodegroup-config calls" "$(grep -c update-nodegroup-config "$STATE/calls" || true)" 0

case_ "TC-MM-008: a bad mode is rejected"
fresh
if run sideways; then check "exit status" ok fail; else check "exit status" fail fail; fi

echo
echo "market-mode: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]

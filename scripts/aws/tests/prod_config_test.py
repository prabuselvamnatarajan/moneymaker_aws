"""Static checks on the prod overlay, Terraform defaults and add-on versions.

Needs PyYAML and either `kustomize` or `kubectl` on PATH. No cluster needed.
    python3 scripts/aws/tests/prod_config_test.py
"""

import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest

import yaml

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
PINNED = {"zookeeper", "kafka-broker-1", "kafka-broker-2", "kafka-broker-3"}
SAFE_TO_EVICT = "cluster-autoscaler.kubernetes.io/safe-to-evict"


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8") as fh:
        return fh.read()


def build_prod(rel="k8s/overlays/prod"):
    overlay = os.path.join(ROOT, rel)
    if shutil.which("kustomize"):
        cmd = ["kustomize", "build", overlay]
    else:
        cmd = ["kubectl", "kustomize", overlay]
    out = subprocess.run(cmd, check=True, capture_output=True, text=True).stdout
    return [d for d in yaml.safe_load_all(out) if d]


def tf_default(name):
    m = re.search(r'variable "%s" \{.*?default\s*=\s*(.+?)\n' % name, read("terraform/prod/variables.tf"), re.S)
    return m.group(1).strip()


def tfvars(name):
    m = re.search(r"^%s\s*=\s*(.+?)(\s*#.*)?$" % name, read("terraform/prod/terraform.tfvars.example"), re.M)
    return m.group(1).strip()


def shell_default(rel, var):
    m = re.search(r'^%s="\$\{%s:-([^}]*)\}"' % (var, var), read(rel), re.M)
    return m.group(1)


class ProdOverlay(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.docs = build_prod()
        cls.workloads = {
            d["metadata"]["name"]: d for d in cls.docs if d["kind"] in ("Deployment", "StatefulSet")
        }

    def test_tc_infra_001_kafka_and_zookeeper_are_never_drained(self):
        classes = {d["metadata"]["name"] for d in self.docs if d["kind"] == "PriorityClass"}
        for name in sorted(PINNED):
            tmpl = self.workloads[name]["spec"]["template"]
            self.assertEqual((tmpl["metadata"].get("annotations") or {}).get(SAFE_TO_EVICT), "false", name)
            self.assertIn(tmpl["spec"].get("priorityClassName"), classes, name)

    def test_tc_infra_002_brokers_run_on_zookeepers_node(self):
        zk_labels = self.workloads["zookeeper"]["spec"]["template"]["metadata"]["labels"]
        for name in ("kafka-broker-1", "kafka-broker-2", "kafka-broker-3"):
            terms = self.workloads[name]["spec"]["template"]["spec"]["affinity"]["podAffinity"][
                "requiredDuringSchedulingIgnoredDuringExecution"
            ]
            self.assertEqual(len(terms), 1, name)
            self.assertEqual(terms[0]["topologyKey"], "kubernetes.io/hostname", name)
            for k, v in terms[0]["labelSelector"]["matchLabels"].items():
                self.assertEqual(zk_labels.get(k), v, name)

    def test_tc_infra_003_only_kafka_and_zookeeper_pin_a_node(self):
        pinned = {
            name
            for name, d in self.workloads.items()
            if (d["spec"]["template"]["metadata"].get("annotations") or {}).get(SAFE_TO_EVICT) == "false"
        }
        self.assertEqual(pinned, PINNED)

    def test_tc_infra_004_reduce_list_matches_the_prod_replica_floor(self):
        floor3 = {
            d["metadata"]["name"]
            for d in self.docs
            if d["kind"] == "HorizontalPodAutoscaler" and d["spec"].get("minReplicas", 1) > 1
        }
        script = read("scripts/aws/market-mode.sh")
        reduce = set(re.search(r'^REDUCE="\n(.*?)"', script, re.M | re.S).group(1).split())
        self.assertEqual(reduce, floor3)


class Versions(unittest.TestCase):
    def test_tc_infra_005_autoscaler_matches_kubernetes_minor(self):
        k8s = tf_default("kubernetes_version").strip('"')
        self.assertEqual(tfvars("kubernetes_version").strip('"'), k8s)
        tag = shell_default("scripts/aws/install-cluster-addons.sh", "CLUSTER_AUTOSCALER_IMAGE_TAG")
        self.assertRegex(tag, r"^v\d+\.\d+\.\d+$")
        self.assertEqual(".".join(tag[1:].split(".")[:2]), k8s)

    def test_tc_infra_006_every_chart_is_pinned(self):
        for var in (
            "ALB_CONTROLLER_CHART_VERSION",
            "METRICS_SERVER_CHART_VERSION",
            "CLUSTER_AUTOSCALER_CHART_VERSION",
        ):
            self.assertRegex(shell_default("scripts/aws/install-cluster-addons.sh", var), r"^\d+\.\d+\.\d+$", var)

    def test_tc_infra_007_addons_refuse_a_mismatched_autoscaler(self):
        with tempfile.TemporaryDirectory() as tmp:
            calls = os.path.join(tmp, "calls")
            for tool in ("aws", "kubectl", "helm"):
                path = os.path.join(tmp, tool)
                with open(path, "w", encoding="utf-8") as fh:
                    fh.write('#!/usr/bin/env bash\necho "%s $*" >>"%s"\n' % (tool, calls))
                os.chmod(path, 0o755)
            outputs = {
                k: {"value": "x"}
                for k in (
                    "cluster_name aws_region vpc_id alb_controller_role_arn efs_file_system_id "
                    "acm_certificate_arn ecr_registry domain_name route53_zone_id "
                    "cluster_autoscaler_role_arn node_group_name"
                ).split()
            }
            outputs["kubernetes_version"] = {"value": "1.37"}
            outputs["ecr_repositories"] = {"value": ["a"]}
            tf_out = os.path.join(tmp, "outputs.json")
            with open(tf_out, "w", encoding="utf-8") as fh:
                json.dump(outputs, fh)
            env = dict(os.environ, PATH=tmp + os.pathsep + os.environ["PATH"], TF_OUTPUTS=tf_out,
                       CLUSTER_AUTOSCALER_IMAGE_TAG="v1.36.1")
            res = subprocess.run(["bash", os.path.join(ROOT, "scripts/aws/install-cluster-addons.sh")],
                                 env=env, capture_output=True, text=True)
            self.assertEqual(res.returncode, 1, res.stdout + res.stderr)
            self.assertIn("does not match Kubernetes 1.37", res.stderr)
            self.assertFalse(os.path.exists(calls), "nothing may be installed after a mismatch")


class Nodes(unittest.TestCase):
    def test_tc_infra_008_node_sizes_agree(self):
        types = json.loads(tf_default("node_instance_types"))
        self.assertEqual(json.loads(tfvars("node_instance_types")), types)
        # Cluster Autoscaler assumes one shape per node group.
        self.assertEqual(len({t.split(".")[1] for t in types}), 1, types)
        market = int(shell_default("scripts/aws/market-mode.sh", "MARKET_MIN_NODES"))
        after = int(shell_default("scripts/aws/market-mode.sh", "AFTER_HOURS_MIN_NODES"))
        node_max = int(tf_default("node_max_size"))
        self.assertEqual(int(tfvars("node_max_size")), node_max)
        self.assertLessEqual(after, market)
        self.assertLessEqual(market, node_max)
        self.assertEqual(after, 1, "after hours should run on one node")


# Services that act on a user's broker account from a user id in the request.
# They have no login check of their own, so only cluster-internal callers may
# reach them.
INTERNAL_ONLY_UPSTREAMS = ("placeorder", "get-orderbook", "get-funds-and-margin")


def public_proxy_targets(conf):
    """Upstream hosts the reverse proxy forwards outside requests to."""
    return set(re.findall(r"proxy_pass\s+https?://([A-Za-z0-9_.-]+)", conf))


class PublicRoutes(unittest.TestCase):
    def assert_internal_only(self, conf, where):
        exposed = public_proxy_targets(conf) & set(INTERNAL_ONLY_UPSTREAMS)
        self.assertEqual(exposed, set(), "%s routes outside traffic to %s" % (where, sorted(exposed)))

    def test_tc_infra_009_prod_proxy_never_routes_order_or_funds_services(self):
        confs = [
            d["data"]["nginx.conf"]
            for d in build_prod()
            if d["kind"] == "ConfigMap" and "nginx.conf" in d.get("data", {})
        ]
        self.assertTrue(confs, "prod overlay must ship an nginx.conf")
        for conf in confs:
            self.assert_internal_only(conf, "prod nginx.conf")

    def test_tc_infra_010_every_checked_in_proxy_config_keeps_them_internal(self):
        for rel in ("k8s/base/files/nginx.conf", "certs/nginx.conf", "certs/nginx.ci.conf",
                    "certs/nginx.ci.k8s.conf", "k8s/overlays/ci/files/nginx.conf"):
            if os.path.exists(os.path.join(ROOT, rel)):
                self.assert_internal_only(read(rel), rel)

    def test_tc_sec_020_proxy_refuses_the_gateway_only_api(self):
        for rel in ("k8s/base/files/nginx.conf", "certs/nginx.conf", "certs/nginx.ci.conf",
                    "certs/nginx.ci.k8s.conf", "k8s/overlays/ci/files/nginx.conf"):
            conf = read(rel)
            routes = conf.count("location /backtestapp/ {")
            blocks = len(re.findall(r"location ~\* \^/backtestapp/\+internal\(/\|\$\) \{\s*return 404;", conf))
            self.assertEqual(blocks, routes, "%s must refuse /backtestapp/internal in every server" % rel)

    def test_tc_infra_011_check_catches_an_exposed_route(self):
        conf = "location /placeorder {\n  proxy_pass http://placeorder:80/;\n}"
        self.assertEqual(public_proxy_targets(conf) & set(INTERNAL_ONLY_UPSTREAMS), {"placeorder"})


def container_env(workload):
    env = {}
    for c in workload["spec"]["template"]["spec"]["containers"]:
        for e in c.get("env", []):
            env[e["name"]] = e
    return env


class OrderCallers(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.workloads = {d["metadata"]["name"]: d for d in build_prod() if d["kind"] == "Deployment"}

    def test_tc_infra_012_placeorder_requires_caller_tokens_from_the_secret(self):
        env = container_env(self.workloads["placeorder"])
        self.assertEqual(env["PLACEORDER_STRATEGIES_TOKEN"]["valueFrom"]["secretKeyRef"]["key"], "PLACEORDER_STRATEGIES_TOKEN")
        self.assertEqual(env["PLACEORDER_GATEWAY_TOKEN"]["valueFrom"]["secretKeyRef"]["key"], "PLACEORDER_GATEWAY_TOKEN")
        self.assertEqual(env["PLACEORDER_CALLER_TOKENS"]["value"],
                         "strategies:$(PLACEORDER_STRATEGIES_TOKEN),strategy-gateway:$(PLACEORDER_GATEWAY_TOKEN)")

    def test_tc_infra_013_every_order_caller_sends_its_token(self):
        callers = [n for n, w in self.workloads.items() if "PLACEORDER_API" in container_env(w)]
        self.assertTrue(callers)
        # Each caller sends its own name with the token that belongs to it.
        expected = {"strategies": "PLACEORDER_STRATEGIES_TOKEN", "strategy-gateway": "PLACEORDER_GATEWAY_TOKEN"}
        self.assertIn("strategy-gateway", callers)
        for name in callers:
            env = container_env(self.workloads[name])
            caller = env.get("PLACEORDER_CALLER_NAME", {}).get("value")
            self.assertIn(caller, expected, name)
            self.assertEqual(caller == "strategy-gateway", name == "strategy-gateway", name)
            self.assertEqual(env["PLACEORDER_CALLER_TOKEN"]["valueFrom"]["secretKeyRef"]["key"], expected[caller], name)

    def test_tc_infra_014_prod_deploy_refuses_to_run_without_the_token(self):
        required = re.search(r'^REQUIRED_SECRET_KEYS="([^"]*)"', read("scripts/aws/deploy-prod.sh"), re.M).group(1).split()
        for key in ("PLACEORDER_STRATEGIES_TOKEN", "PLACEORDER_GATEWAY_TOKEN", "STRATEGY_GATEWAY_TOKEN"):
            self.assertIn(key, required)


class NetworkPolicies(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        docs = build_prod()
        cls.policies = {d["metadata"]["name"]: d["spec"] for d in docs if d["kind"] == "NetworkPolicy"}
        cls.workloads = {d["metadata"]["name"]: d for d in docs if d["kind"] == "Deployment"}

    def test_tc_sec_004_no_pod_reaches_instance_metadata(self):
        spec = self.policies["deny-instance-metadata"]
        self.assertEqual(spec["podSelector"], {})
        self.assertEqual(spec["policyTypes"], ["Egress"])
        blocks = [p["ipBlock"] for rule in spec["egress"] for p in rule["to"] if "ipBlock" in p]
        self.assertEqual(blocks, [{"cidr": "0.0.0.0/0", "except": ["169.254.169.254/32"]}])

    def test_tc_sec_017_only_order_callers_reach_placeorder(self):
        spec = self.policies["placeorder-ingress"]
        self.assertEqual(spec["podSelector"], {"matchLabels": {"app": "placeorder"}})
        sources = [p for rule in spec["ingress"] for p in rule["from"]]
        self.assertEqual(sources, [{"podSelector": {"matchLabels": {"moneymaker.io/order-caller": "true"}}}])
        callers = {n for n, w in self.workloads.items()
                   if w["spec"]["template"]["metadata"]["labels"].get("moneymaker.io/order-caller") == "true"}
        senders = {n for n, w in self.workloads.items() if "PLACEORDER_API" in container_env(w)}
        self.assertEqual(callers, senders, "every service that calls placeorder, and only those, carries the label")

    def test_tc_sec_018_funds_and_orderbook_are_closed_to_other_pods(self):
        funds = [p for rule in self.policies["funds-and-margin-ingress"]["ingress"] for p in rule["from"]]
        self.assertEqual(funds, [{"podSelector": {"matchLabels": {"app": "placeorder"}}}])
        self.assertEqual(self.policies["orderbook-ingress"].get("ingress", []), [])

    def test_tc_sec_019_eks_enforces_network_policies(self):
        tf = read("terraform/prod/eks.tf")
        block = re.search(r'resource "aws_eks_addon" "vpc_cni" \{(.*?)\n\}', tf, re.S).group(1)
        self.assertIn('addon_name                  = "vpc-cni"', block)
        self.assertRegex(block, r'enableNetworkPolicy\s*=\s*"true"')


class StrategyRunners(unittest.TestCase):
    """The namespace where user strategy code runs."""

    @classmethod
    def setUpClass(cls):
        cls.docs = build_prod("k8s/strategy-runners/overlays/prod")
        cls.by_kind = {}
        for d in cls.docs:
            cls.by_kind.setdefault(d["kind"], {})[d["metadata"]["name"]] = d

    def test_tc_run_040_namespace_enforces_restricted_pod_security(self):
        labels = self.by_kind["Namespace"]["strategy-runners"]["metadata"]["labels"]
        self.assertEqual(labels["pod-security.kubernetes.io/enforce"], "restricted")

    def test_tc_run_041_runners_have_no_egress_and_only_the_gateway_gets_in(self):
        deny = self.by_kind["NetworkPolicy"]["default-deny-all"]["spec"]
        self.assertEqual(deny["podSelector"], {})
        self.assertEqual(sorted(deny["policyTypes"]), ["Egress", "Ingress"])
        self.assertNotIn("egress", deny)
        self.assertNotIn("ingress", deny)
        allow = self.by_kind["NetworkPolicy"]["runner-ingress-from-gateway"]["spec"]
        self.assertEqual(allow["policyTypes"], ["Ingress"])
        sources = [p for rule in allow["ingress"] for p in rule["from"]]
        self.assertEqual(sources, [{
            "namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "moneymaker"}},
            "podSelector": {"matchLabels": {"app": "strategy-gateway"}},
        }])
        for doc in self.docs:
            if doc["kind"] == "NetworkPolicy":
                self.assertNotIn("egress", doc["spec"], "no policy may open egress for runners")

    def test_tc_run_042_gateway_role_is_limited_to_pods_and_secrets_here(self):
        role = self.by_kind["Role"]["strategy-runner-manager"]
        self.assertEqual(role["metadata"]["namespace"], "strategy-runners")
        self.assertEqual(sorted(r for rule in role["rules"] for r in rule["resources"]), ["pods", "secrets"])
        for rule in role["rules"]:
            self.assertNotIn("*", rule["verbs"])
            self.assertNotIn("pods/exec", rule["resources"])
        self.assertNotIn("ClusterRole", self.by_kind)
        self.assertNotIn("ClusterRoleBinding", self.by_kind)
        subjects = self.by_kind["RoleBinding"]["strategy-gateway-manages-runners"]["subjects"]
        self.assertEqual(subjects, [{"kind": "ServiceAccount", "name": "strategy-gateway", "namespace": "moneymaker"}])

    def test_tc_run_043_prod_runners_use_the_nitro_sandbox_runtime(self):
        rc = self.by_kind["RuntimeClass"]["isolated-sandbox"]
        self.assertEqual(rc["handler"], "isolated-sandbox")
        self.assertEqual(rc["scheduling"]["nodeSelector"], {"eks.amazonaws.com/nitro-sandbox": "true"})
        tf = read("terraform/prod/sandbox_nodes.tf")
        self.assertIn("moneymaker.io/strategy-sandbox=true:NoSchedule", tf)
        self.assertIn('http_put_response_hop_limit = 1', tf)

    def test_tc_run_044_namespace_has_a_quota(self):
        quota = self.by_kind["ResourceQuota"]["strategy-runners"]["spec"]["hard"]
        self.assertEqual(quota["services"], "0")
        self.assertLessEqual(int(quota["pods"]), 200)


class StrategyGateway(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.docs = build_prod()
        cls.gw = next(d for d in cls.docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "strategy-gateway")

    def test_tc_run_045_prod_gateway_refuses_runners_outside_the_sandbox(self):
        env = container_env(self.gw)
        self.assertEqual(env["RUNNER_RUNTIME_CLASS"]["value"], "isolated-sandbox")
        self.assertEqual(env["RUNNER_REQUIRE_SANDBOX"]["value"], "true")

    def test_tc_run_046_runner_image_follows_the_prod_image_rewrite(self):
        overlay = os.path.join(ROOT, "k8s/overlays/prod/kustomization.yaml")
        original = read("k8s/overlays/prod/kustomization.yaml")
        try:
            with open(overlay, "a", encoding="utf-8") as f:
                f.write('\nimages:\n  - name: strategy-runner\n    newName: 1.dkr.ecr/strategy-runner\n    newTag: "sha-t"\n')
            gw = next(d for d in build_prod() if d["kind"] == "Deployment" and d["metadata"]["name"] == "strategy-gateway")
        finally:
            with open(overlay, "w", encoding="utf-8") as f:
                f.write(original)
        self.assertEqual(container_env(gw)["RUNNER_IMAGE"]["value"], "1.dkr.ecr/strategy-runner:sha-t")

    def test_tc_run_047_one_gateway_with_its_own_service_account(self):
        spec = self.gw["spec"]
        self.assertEqual(spec["replicas"], 1)
        self.assertEqual(spec["strategy"]["type"], "Recreate")
        self.assertEqual(spec["template"]["spec"]["serviceAccountName"], "strategy-gateway")
        hpas = [d for d in self.docs if d["kind"] == "HorizontalPodAutoscaler" and d["spec"]["scaleTargetRef"]["name"] == "strategy-gateway"]
        self.assertEqual(hpas, [])

    def test_tc_run_048_backtestapp_gets_the_gateway_token_from_the_secret(self):
        app = next(d for d in self.docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "backtest-app")
        self.assertEqual(container_env(app)["STRATEGY_GATEWAY_TOKEN"]["valueFrom"]["secretKeyRef"]["key"], "STRATEGY_GATEWAY_TOKEN")
        self.assertEqual(container_env(self.gw)["STRATEGY_GATEWAY_TOKEN"]["valueFrom"]["secretKeyRef"]["key"], "STRATEGY_GATEWAY_TOKEN")


SECRETS_RW = {
    "backtest-app", "placeorder", "upstock-login", "get-ltp", "get-ohlc", "get-fullmarketquote",
    "get-funds-and-margin", "get-orderbook", "get-option-contracts", "get-put-call-option-chain",
    "connect-upstox-web-socket",
}


class SecretsRedis(unittest.TestCase):
    """Phase 6a: broker tokens live in their own Redis, reachable only by the services that call brokers."""

    @classmethod
    def setUpClass(cls):
        cls.docs = build_prod()
        cls.workloads = {d["metadata"]["name"]: d for d in cls.docs if d["kind"] in ("Deployment", "StatefulSet")}
        cls.policies = {d["metadata"]["name"]: d["spec"] for d in cls.docs if d["kind"] == "NetworkPolicy"}
        cls.redis = cls.workloads["redis-secrets"]["spec"]["template"]["spec"]

    def test_tc_sec_024_default_user_is_off_and_users_are_scoped(self):
        args = self.redis["containers"][0]["args"]
        joined = " ".join(args)
        self.assertIn("--user default off", joined)
        rw = args[args.index("secrets_rw"):args.index("secrets_ro")]
        ro = args[args.index("secrets_ro"):]
        for user in (rw, ro):
            self.assertIn("-@all", user)
            self.assertIn("resetchannels", user)
            self.assertFalse([a for a in user if a.startswith("~*") or a in ("+@all", "allkeys", "+@admin", "+@dangerous", "+keys", "+flushall", "+config")])
        self.assertEqual([a for a in rw if "~" in a], ["~redis_upstox_access_token*", "~broker_session:*", "~broker_login_lock:*"])
        self.assertEqual([a for a in ro if "~" in a], ["%R~redis_upstox_access_token*"])
        self.assertEqual({a for a in ro if a.startswith("+")}, {"+@connection", "+get", "+mget"})

    def test_tc_sec_025_only_broker_callers_have_the_secrets_redis(self):
        holders = {n for n, w in self.workloads.items() if "SECRETS_REDIS_URL" in container_env(w)}
        self.assertEqual(holders, SECRETS_RW | {"strategy-gateway"})
        for name in SECRETS_RW:
            env = container_env(self.workloads[name])
            self.assertEqual(env["SECRETS_REDIS_URL"]["valueFrom"]["secretKeyRef"]["key"], "SECRETS_REDIS_URL", name)
            self.assertEqual(self.workloads[name]["spec"]["template"]["metadata"]["labels"]["moneymaker.io/secrets-redis"], "rw", name)
        gw = self.workloads["strategy-gateway"]
        self.assertEqual(container_env(gw)["SECRETS_REDIS_URL"]["valueFrom"]["secretKeyRef"]["key"], "SECRETS_REDIS_RO_URL")
        self.assertEqual(gw["spec"]["template"]["metadata"]["labels"]["moneymaker.io/secrets-redis"], "ro")

    def test_tc_sec_026_network_policy_admits_only_labelled_pods(self):
        spec = self.policies["redis-secrets-ingress"]
        self.assertEqual(spec["podSelector"]["matchLabels"], {"app": "redis-secrets"})
        self.assertEqual(spec["policyTypes"], ["Ingress"])
        (rule,) = spec["ingress"]
        (peer,) = rule["from"]
        self.assertEqual(peer["podSelector"]["matchExpressions"], [{"key": "moneymaker.io/secrets-redis", "operator": "In", "values": ["rw", "ro"]}])
        labelled = {n for n, w in self.workloads.items() if "moneymaker.io/secrets-redis" in w["spec"]["template"]["metadata"].get("labels", {})}
        self.assertEqual(labelled, SECRETS_RW | {"strategy-gateway"})

    def test_tc_sec_027_hardened_pod_and_no_host_port(self):
        c = self.redis["containers"][0]
        self.assertTrue(self.redis["securityContext"]["runAsNonRoot"])
        self.assertTrue(c["securityContext"]["readOnlyRootFilesystem"])
        self.assertFalse(c["securityContext"]["allowPrivilegeEscalation"])
        self.assertFalse(self.redis["automountServiceAccountToken"])
        self.assertFalse(any("hostPort" in p for p in c["ports"]))

    def test_tc_sec_028_prod_deploy_requires_the_secrets_redis_keys(self):
        required = re.search(r'^REQUIRED_SECRET_KEYS="([^"]*)"', read("scripts/aws/deploy-prod.sh"), re.M).group(1).split()
        for key in ("SECRETS_REDIS_RW_PASSWORD", "SECRETS_REDIS_RO_PASSWORD", "SECRETS_REDIS_URL", "SECRETS_REDIS_RO_URL"):
            self.assertIn(key, required)


KAFKA_ROLES = {"mm-strategy": "KAFKA_STRATEGY_PASSWORD", "mm-gateway": "KAFKA_GATEWAY_PASSWORD", "mm-platform": "KAFKA_PLATFORM_PASSWORD"}


class KafkaAuth(unittest.TestCase):
    """Phase 6b: Kafka needs a SASL/SCRAM login and every principal is limited by ACLs."""

    @classmethod
    def setUpClass(cls):
        cls.docs = build_prod()
        cls.workloads = {d["metadata"]["name"]: d for d in cls.docs if d["kind"] in ("Deployment", "StatefulSet", "Job")}
        cls.policies = {d["metadata"]["name"]: d["spec"] for d in cls.docs if d["kind"] == "NetworkPolicy"}
        cls.script = next(d for d in cls.docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "kafka-acls")["data"]["kafka-acls.sh"]

    def test_tc_sec_032_brokers_accept_only_sasl_and_deny_by_default(self):
        for i in (1, 2, 3):
            env = {k: v.get("value") for k, v in container_env(self.workloads[f"kafka-broker-{i}"]).items()}
            self.assertEqual(env["KAFKA_CFG_LISTENERS"], "SASL_PLAINTEXT://0.0.0.0:9092")
            self.assertEqual(env["KAFKA_CFG_LISTENER_SECURITY_PROTOCOL_MAP"], "SASL_PLAINTEXT:SASL_PLAINTEXT")
            self.assertEqual(env["KAFKA_CFG_SASL_ENABLED_MECHANISMS"], "SCRAM-SHA-512")
            self.assertEqual(env["KAFKA_CFG_AUTHORIZER_CLASS_NAME"], "kafka.security.authorizer.AclAuthorizer")
            self.assertEqual(env["KAFKA_CFG_ALLOW_EVERYONE_IF_NO_ACL_FOUND"], "false")
            self.assertEqual(env["KAFKA_CFG_SUPER_USERS"], "User:mm-broker")
            self.assertNotIn("ALLOW_PLAINTEXT_LISTENER", env)
            self.assertNotIn("PLAINTEXT://", env["KAFKA_CFG_ADVERTISED_LISTENERS"].replace("SASL_PLAINTEXT://", ""))

    def test_tc_sec_033_every_kafka_client_logs_in_with_its_role(self):
        clients = {n: w for n, w in self.workloads.items() if "KAFKA_BROKERS" in container_env(w)}
        self.assertIn("strategy-gateway", clients)
        for name, w in clients.items():
            env = container_env(w)
            role = env["KAFKA_SASL_USERNAME"]["value"]
            expected = "mm-strategy" if ("msb" in name or "liquidity-sweep" in name) else "mm-gateway" if name == "strategy-gateway" else "mm-platform"
            self.assertEqual(role, expected, name)
            self.assertEqual(env["KAFKA_SASL_PASSWORD"]["valueFrom"]["secretKeyRef"]["key"], KAFKA_ROLES[role], name)

    def test_tc_sec_034_acls_grant_strategies_and_gateway_read_only(self):
        lines = [l for l in self.script.splitlines() if l.startswith("acl ") or l.strip().startswith("acl ")]
        strategy = [l for l in lines if "User:mm-strategy" in l]
        gateway = [l for l in lines if "User:mm-gateway" in l]
        for l in strategy + gateway:
            ops = set(re.findall(r"--operation (\w+)", l))
            self.assertTrue(ops <= {"Read", "Describe"}, l)
            self.assertNotIn("--topic '*'", l)
            self.assertNotIn("--cluster", l)
        self.assertTrue(any("user_strategy_live_data" in l for l in self.script.splitlines() if "mm-gateway" in l or "for t in user_strategy" in l))
        self.assertIn("--group strategy_gateway_group", self.script)

    def test_tc_sec_035_acl_job_runs_as_the_broker_admin(self):
        job = self.workloads["kafka-acls"]
        env = container_env(job)
        self.assertEqual(env["KAFKA_ADMIN_USER"]["value"], "mm-broker")
        self.assertEqual(env["KAFKA_ADMIN_PASSWORD"]["valueFrom"]["secretKeyRef"]["key"], "KAFKA_BROKER_PASSWORD")
        self.assertIn("delete job kafka-acls", read("scripts/deploy-k8s.sh"))

    def test_tc_sec_038_topics_read_only_principals_consume_are_precreated(self):
        # mm-strategy and mm-gateway may not create topics, so the ACL job
        # creates every topic they read before they first subscribe.
        self.assertIn("kafka-topics.sh", self.script)
        self.assertIn("--create --if-not-exists", self.script)
        self.assertIn('CONSUMED_TOPICS="user_strategy_live_data user_strategy_backtest_data"', self.script)
        self.assertIn("for t in msb liquidity_sweep msb_pts", self.script.split("CONSUMED_TOPICS=")[1])

    def test_tc_sec_036_only_brokers_reach_zookeeper(self):
        spec = self.policies["zookeeper-ingress"]
        self.assertEqual(spec["podSelector"]["matchLabels"], {"app": "zookeeper"})
        (rule,) = spec["ingress"]
        self.assertEqual(rule["from"][0]["podSelector"]["matchExpressions"][0]["values"], ["kafka-broker-1", "kafka-broker-2", "kafka-broker-3"])
        for name, w in self.workloads.items():
            for c in w["spec"]["template"]["spec"].get("initContainers", []):
                self.assertNotIn("zookeeper:2181", " ".join(c.get("command", []) + c.get("args", [])), name)

    def test_tc_sec_037_prod_deploy_requires_the_kafka_passwords(self):
        required = re.search(r'^REQUIRED_SECRET_KEYS="([^"]*)"', read("scripts/aws/deploy-prod.sh"), re.M).group(1).split()
        for key in ("KAFKA_BROKER_PASSWORD", "KAFKA_PLATFORM_PASSWORD", "KAFKA_STRATEGY_PASSWORD", "KAFKA_GATEWAY_PASSWORD"):
            self.assertIn(key, required)


class Monitoring(unittest.TestCase):
    """Phase 6c: CloudWatch monitoring is opt-in and its filters match what the services log."""

    tf = None

    @classmethod
    def setUpClass(cls):
        cls.tf = read("terraform/prod/monitoring.tf")

    def test_tc_mon_001_off_by_default_and_every_resource_is_gated(self):
        self.assertEqual(tf_default("enable_monitoring"), "false")
        for block in re.findall(r'^(resource|data) "[^"]+" "[^"]+" \{\n(.*?)^\}', self.tf, re.M | re.S):
            body = block[1]
            self.assertTrue(re.search(r"^\s*(count|for_each)\s*=", body, re.M), body[:80])

    def test_tc_mon_002_metric_filters_match_the_logged_events(self):
        logged = set()
        for rel in ("MicroServices/Orders/placeOrders/server.js", "StrategyRuntime/gateway/src/session.js"):
            logged |= set(re.findall(r"MM_EVENT \$\{JSON\.stringify\(\{ event: '([a-z_]+)'", read(rel)))
        self.assertEqual(logged, {"order_caller_refused", "order_intent_refused", "strategy_failed"})
        for name in logged:
            self.assertIn(f'\\"MM_EVENT\\" \\"{name}\\"', self.tf)

    def test_tc_mon_003_standard_container_insights_and_short_retention(self):
        self.assertIn("enhanced_container_insights = false", self.tf)
        self.assertEqual(tf_default("log_retention_days"), "7")

    def test_tc_mon_004_infra_workflows_pass_the_switches(self):
        for wf in ("infra-apply.yml", "infra-destroy.yml"):
            text = read(f".github/workflows/{wf}")
            for var in ("TF_VAR_sandbox_ami_id", "TF_VAR_enable_monitoring", "TF_VAR_alarm_email"):
                self.assertIn(var, text, wf)


if __name__ == "__main__":
    unittest.main(verbosity=2)

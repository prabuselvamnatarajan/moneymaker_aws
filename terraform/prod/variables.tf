variable "aws_region" {
  description = "AWS region for EKS, ACM (regional), and EFS"
  type        = string
  default     = "ap-south-1"
}

variable "cluster_name" {
  description = "EKS cluster name"
  type        = string
  default     = "moneymaker-prod"
}

variable "vpc_cidr" {
  description = "CIDR for the prod VPC"
  type        = string
  default     = "10.40.0.0/16"
}

variable "availability_zones" {
  description = "AZs for public/private subnets (must be length 2 or 3)"
  type        = list(string)
  default     = ["ap-south-1a", "ap-south-1b", "ap-south-1c"]
}

variable "node_instance_types" {
  description = "EC2 instance types for the managed node group, in preference order. Keep them the same size (Cluster Autoscaler assumes one shape per group)."
  type        = list(string)
  # 4 vCPU / 16 GiB, 58 pods each. After hours everything left running fits on
  # one node; market hours need two (pod count), HPA peaks up to five. Nodes of
  # this size let capacity follow the schedule in small, cheap steps.
  # m6i.xlarge (same shape) is the fallback if m7i capacity is short.
  default = ["m7i.xlarge", "m6i.xlarge"]
}

variable "node_availability_zone" {
  description = "Single AZ for worker nodes. EBS volumes (Mongo, Redis) are zonal, so one AZ keeps every pod schedulable when nodes scale down after market hours."
  type        = string
  default     = "ap-south-1a"
}

variable "node_desired_size" {
  description = "Initial node count only; afterwards Cluster Autoscaler owns it (ignored by Terraform)"
  type        = number
  default     = 2
}

variable "node_min_size" {
  description = "Initial minimum node count; scripts/aws/market-mode.sh raises it for market hours and lowers it after (ignored by Terraform)"
  type        = number
  default     = 1
}

variable "node_max_size" {
  description = "Maximum node count Cluster Autoscaler may scale to"
  type        = number
  default     = 6
}

variable "domain_name" {
  description = "Public hostname for the MoneyMaker Ingress"
  type        = string
  default     = "algo.mrcobra.link"
}

variable "route53_zone_name" {
  description = "Existing Route 53 hosted zone name (must already exist)"
  type        = string
  default     = "mrcobra.link"
}

variable "kubernetes_version" {
  description = "EKS Kubernetes version. EKS upgrades one minor version at a time; the node group and add-ons follow it (eks.tf)."
  type        = string
  # 1.36, not 1.37: Cluster Autoscaler has no 1.37 release yet and only
  # supports its own minor (scripts/aws/install-cluster-addons.sh checks).
  default = "1.36"
}

variable "cluster_admin_arns" {
  description = "IAM role/user ARNs given cluster-admin through EKS access entries (the GitHub Actions role plus any humans)"
  type        = list(string)
  default     = []
}

variable "ecr_repositories" {
  description = "ECR repositories for the MoneyMaker images (one per custom image)"
  type        = list(string)
  default = [
    "appinit",
    "upstock-login",
    "connect-upstox-web-socket",
    "get-ltp",
    "get-ohlc",
    "get-fullmarketquote",
    "placeorder",
    "get-orderbook",
    "get-put-call-option-chain",
    "get-option-contracts",
    "get-funds-and-margin",
    "wsdatasplitterconsumer",
    "storer-consumer",
    "strategy-chooser-consumer",
    "position-tracker-consumer",
    "deployment-symbol-resolver-consumer",
    "backteststreamer",
    "backtestclient",
    "backtestapp",
    "backtestui",
    "exporttofile",
    "timeframe-constructor",
    "stream-to-client",
    "msb-strategy",
    "msb-pts-strategy",
    "liquidity-sweep-strategy",
    "strategy-runner",
    "strategy-gateway",
  ]
}

variable "ecr_keep_images" {
  description = "How many images each ECR repository keeps (older ones expire)"
  type        = number
  default     = 30
}

check "node_az_in_vpc" {
  assert {
    condition     = contains(var.availability_zones, var.node_availability_zone)
    error_message = "node_availability_zone must be one of availability_zones."
  }
}

# ── Strategy sandbox nodes (user-written strategies) ─────────────────────────
# Runner pods for user strategies run with runtimeClassName isolated-sandbox
# (AWS Nitro Sandboxes: one Firecracker microVM per pod). On standard EKS
# this needs a custom AMI built as described in
# https://docs.aws.amazon.com/eks/latest/userguide/sandboxing-ami-create-update.html
# (Amazon Linux 2023 EKS AMI, kernel 6.18.51+, Nitro Sandbox shim and CRI
# proxy, Firecracker 1.18+, containerd 2 with the isolated-sandbox handler).
# Leave sandbox_ami_id empty to create no sandbox nodes; the gateway then
# refuses to start user strategies in prod (RUNNER_REQUIRE_SANDBOX).
variable "sandbox_ami_id" {
  description = "Custom Nitro Sandbox AMI for strategy runner nodes. Empty = no sandbox node group."
  type        = string
  default     = ""
}

variable "sandbox_instance_types" {
  description = "Instance types for sandbox nodes. Must support Nitro Enclaves and match the AMI architecture (x86_64 here, like the runner image)."
  type        = list(string)
  default     = ["m7i.large", "m6i.large"]
}

variable "sandbox_min_size" {
  type    = number
  default = 1
}

variable "sandbox_max_size" {
  type    = number
  default = 4
}

# Monitoring (monitoring.tf). Off by default: turning it on adds CloudWatch
# charges, roughly USD 10 to 30 a month at the current cluster size (Container
# Insights metrics, container log ingestion kept for log_retention_days, a few
# alarms and one dashboard).
variable "enable_monitoring" {
  description = "Create CloudWatch Container Insights, log-based security alarms, an SNS alert topic and a dashboard."
  type        = bool
  default     = false
}

variable "alarm_email" {
  description = "Email address subscribed to alerts. Empty = topic only (subscribe later in the console). AWS sends a confirmation email first."
  type        = string
  default     = ""
}

variable "log_retention_days" {
  description = "Days to keep container logs in CloudWatch."
  type        = number
  default     = 7
}

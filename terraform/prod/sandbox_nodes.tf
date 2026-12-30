# Nodes that run user strategy runners inside AWS Nitro Sandboxes. Only
# runner pods tolerate the taint, so nothing else lands here, and runner pods
# select these nodes through the isolated-sandbox RuntimeClass.
locals {
  sandbox_enabled = var.sandbox_ami_id != ""
  sandbox_labels = {
    "eks.amazonaws.com/nitro-sandbox" = "true"
    "moneymaker.io/strategy-sandbox"  = "true"
  }
}

resource "aws_launch_template" "sandbox" {
  count       = local.sandbox_enabled ? 1 : 0
  name_prefix = "${var.cluster_name}-sandbox-"
  image_id    = var.sandbox_ami_id

  # Pods on these nodes must not reach the instance role: require IMDSv2 with
  # a hop limit of 1, so only the host itself can read metadata.
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  enclave_options {
    enabled = true
  }

  # A custom AMI does not get the EKS bootstrap merged in, so join the
  # cluster with nodeadm here.
  user_data = base64encode(<<-MIME
    MIME-Version: 1.0
    Content-Type: multipart/mixed; boundary="BOUNDARY"

    --BOUNDARY
    Content-Type: application/node.eks.aws

    apiVersion: node.eks.aws/v1alpha1
    kind: NodeConfig
    spec:
      cluster:
        name: ${aws_eks_cluster.prod.name}
        apiServerEndpoint: ${aws_eks_cluster.prod.endpoint}
        certificateAuthority: ${aws_eks_cluster.prod.certificate_authority[0].data}
        cidr: ${aws_eks_cluster.prod.kubernetes_network_config[0].service_ipv4_cidr}
      kubelet:
        flags:
          - --node-labels=eks.amazonaws.com/nitro-sandbox=true,moneymaker.io/strategy-sandbox=true
          - --register-with-taints=moneymaker.io/strategy-sandbox=true:NoSchedule

    --BOUNDARY--
    MIME
  )

  tag_specifications {
    resource_type = "instance"
    tags = {
      Name = "${var.cluster_name}-sandbox"
    }
  }
}

resource "aws_eks_node_group" "sandbox" {
  count           = local.sandbox_enabled ? 1 : 0
  cluster_name    = aws_eks_cluster.prod.name
  node_group_name = "${var.cluster_name}-sandbox"
  node_role_arn   = aws_iam_role.eks_nodes.arn
  subnet_ids      = [for sn in aws_subnet.private : sn.id if sn.availability_zone == var.node_availability_zone]
  instance_types  = var.sandbox_instance_types
  capacity_type   = "ON_DEMAND"

  launch_template {
    id      = aws_launch_template.sandbox[0].id
    version = aws_launch_template.sandbox[0].latest_version
  }

  labels = local.sandbox_labels

  taint {
    key    = "moneymaker.io/strategy-sandbox"
    value  = "true"
    effect = "NO_SCHEDULE"
  }

  scaling_config {
    desired_size = var.sandbox_min_size
    min_size     = var.sandbox_min_size
    max_size     = var.sandbox_max_size
  }

  update_config {
    max_unavailable = 1
  }

  lifecycle {
    ignore_changes = [scaling_config[0].desired_size]
  }

  depends_on = [
    aws_iam_role_policy_attachment.eks_worker_node,
    aws_iam_role_policy_attachment.eks_cni,
    aws_iam_role_policy_attachment.eks_ecr_read,
  ]

  tags = {
    Name = "${var.cluster_name}-sandbox"
    # Let Cluster Autoscaler scale this group from its labels and taint.
    "k8s.io/cluster-autoscaler/node-template/label/moneymaker.io/strategy-sandbox" = "true"
    "k8s.io/cluster-autoscaler/node-template/taint/moneymaker.io/strategy-sandbox" = "true:NoSchedule"
  }
}

# CloudWatch monitoring, created only when var.enable_monitoring is true.
#
#   - Container Insights through the amazon-cloudwatch-observability add-on
#     (standard, not enhanced, observability to keep the cost down). Its
#     Fluent Bit ships container logs to
#     /aws/containerinsights/<cluster>/application, kept log_retention_days.
#   - Metric filters on the MM_EVENT lines that placeorder and the strategy
#     gateway write, and on Redis/Kafka permission errors.
#   - Alarms to an SNS topic (optionally emailed), and one dashboard.
#
# Switch off by setting enable_monitoring = false and applying: everything
# here is removed.

locals {
  monitoring    = var.enable_monitoring ? 1 : 0
  app_log_group = "/aws/containerinsights/${var.cluster_name}/application"
  metrics_ns    = "MoneyMaker/Security"
  ci_namespace  = "ContainerInsights"
  event_filters = {
    OrderCallerRefused = {
      pattern     = "\"MM_EVENT\" \"order_caller_refused\""
      threshold   = 1
      period      = 300
      description = "placeorder refused a call without a valid service token. Something inside the cluster tried to place an order it shouldn't."
    }
    OrderIntentRefused = {
      pattern     = "\"MM_EVENT\" \"order_intent_refused\""
      threshold   = 20
      period      = 300
      description = "The strategy gateway refused many order intents from user strategies (limits, foreign deployment, non-tradable symbol)."
    }
    StrategyFailed = {
      pattern     = "\"MM_EVENT\" \"strategy_failed\""
      threshold   = 5
      period      = 900
      description = "Several Studio strategy deployments were stopped (time, memory, crashes or repeated errors)."
    }
    PermissionDenied = {
      pattern     = "?NOPERM ?TOPIC_AUTHORIZATION_FAILED ?GROUP_AUTHORIZATION_FAILED ?CLUSTER_AUTHORIZATION_FAILED"
      threshold   = 1
      period      = 300
      description = "A service was refused by Redis or Kafka ACLs: either a misconfiguration after a deploy or a pod reaching for data it shouldn't."
    }
  }
}

# --- Container Insights add-on -------------------------------------------

data "aws_iam_policy_document" "cloudwatch_agent_assume" {
  count = local.monitoring
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    effect  = "Allow"
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.eks.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.oidc_provider}:sub"
      values   = ["system:serviceaccount:amazon-cloudwatch:cloudwatch-agent"]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.oidc_provider}:aud"
      values   = ["sts.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "cloudwatch_agent" {
  count              = local.monitoring
  name               = "${var.cluster_name}-cloudwatch-agent"
  assume_role_policy = data.aws_iam_policy_document.cloudwatch_agent_assume[0].json
}

resource "aws_iam_role_policy_attachment" "cloudwatch_agent" {
  count      = local.monitoring
  role       = aws_iam_role.cloudwatch_agent[0].name
  policy_arn = "arn:aws:iam::aws:policy/CloudWatchAgentServerPolicy"
}

# Created before the add-on so the retention applies from the first log line.
resource "aws_cloudwatch_log_group" "application" {
  count             = local.monitoring
  name              = local.app_log_group
  retention_in_days = var.log_retention_days
}

data "aws_eks_addon_version" "cloudwatch" {
  count              = local.monitoring
  addon_name         = "amazon-cloudwatch-observability"
  kubernetes_version = aws_eks_cluster.prod.version
  most_recent        = true
}

resource "aws_eks_addon" "cloudwatch" {
  count                       = local.monitoring
  cluster_name                = aws_eks_cluster.prod.name
  addon_name                  = "amazon-cloudwatch-observability"
  addon_version               = data.aws_eks_addon_version.cloudwatch[0].version
  service_account_role_arn    = aws_iam_role.cloudwatch_agent[0].arn
  resolve_conflicts_on_create = "OVERWRITE"
  resolve_conflicts_on_update = "OVERWRITE"
  configuration_values = jsonencode({
    agent = {
      config = {
        logs = {
          metrics_collected = {
            kubernetes = { enhanced_container_insights = false }
          }
        }
      }
    }
  })

  depends_on = [aws_eks_node_group.prod, aws_iam_role_policy_attachment.cloudwatch_agent, aws_cloudwatch_log_group.application]
}

# --- Alerts ----------------------------------------------------------------

resource "aws_sns_topic" "alerts" {
  count = local.monitoring
  name  = "${var.cluster_name}-alerts"
}

resource "aws_sns_topic_subscription" "alerts_email" {
  count     = var.enable_monitoring && var.alarm_email != "" ? 1 : 0
  topic_arn = aws_sns_topic.alerts[0].arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

resource "aws_cloudwatch_log_metric_filter" "events" {
  for_each       = var.enable_monitoring ? local.event_filters : {}
  name           = "${var.cluster_name}-${each.key}"
  log_group_name = aws_cloudwatch_log_group.application[0].name
  pattern        = each.value.pattern
  metric_transformation {
    name          = each.key
    namespace     = local.metrics_ns
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "events" {
  for_each            = var.enable_monitoring ? local.event_filters : {}
  alarm_name          = "${var.cluster_name}-${each.key}"
  alarm_description   = each.value.description
  namespace           = local.metrics_ns
  metric_name         = each.key
  statistic           = "Sum"
  period              = each.value.period
  evaluation_periods  = 1
  threshold           = each.value.threshold
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts[0].arn]

  depends_on = [aws_cloudwatch_log_metric_filter.events]
}

resource "aws_cloudwatch_metric_alarm" "node_cpu" {
  count               = local.monitoring
  alarm_name          = "${var.cluster_name}-node-cpu-high"
  alarm_description   = "Average node CPU above 85% for 15 minutes."
  namespace           = local.ci_namespace
  metric_name         = "node_cpu_utilization"
  dimensions          = { ClusterName = var.cluster_name }
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 3
  threshold           = 85
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts[0].arn]
}

resource "aws_cloudwatch_metric_alarm" "failed_nodes" {
  count               = local.monitoring
  alarm_name          = "${var.cluster_name}-failed-nodes"
  alarm_description   = "A node is not ready."
  namespace           = local.ci_namespace
  metric_name         = "cluster_failed_node_count"
  dimensions          = { ClusterName = var.cluster_name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 2
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts[0].arn]
}

# --- Dashboard ------------------------------------------------------------

resource "aws_cloudwatch_dashboard" "main" {
  count          = local.monitoring
  dashboard_name = "${var.cluster_name}-overview"
  dashboard_body = jsonencode({
    widgets = [
      {
        type = "metric", x = 0, y = 0, width = 12, height = 6
        properties = {
          title   = "Security events (count per 5 minutes)"
          region  = var.aws_region
          stat    = "Sum"
          period  = 300
          metrics = [for k in keys(local.event_filters) : [local.metrics_ns, k]]
        }
      },
      {
        type = "metric", x = 12, y = 0, width = 12, height = 6
        properties = {
          title  = "Nodes: CPU and memory %"
          region = var.aws_region
          stat   = "Average"
          period = 300
          metrics = [
            [local.ci_namespace, "node_cpu_utilization", "ClusterName", var.cluster_name],
            [local.ci_namespace, "node_memory_utilization", "ClusterName", var.cluster_name],
          ]
        }
      },
      {
        type = "metric", x = 0, y = 6, width = 12, height = 6
        properties = {
          title  = "Pods running and nodes"
          region = var.aws_region
          stat   = "Average"
          period = 300
          metrics = [
            [local.ci_namespace, "namespace_number_of_running_pods", "ClusterName", var.cluster_name, "Namespace", "moneymaker"],
            [local.ci_namespace, "namespace_number_of_running_pods", "ClusterName", var.cluster_name, "Namespace", "strategy-runners"],
            [local.ci_namespace, "cluster_node_count", "ClusterName", var.cluster_name],
          ]
        }
      },
      {
        type = "log", x = 12, y = 6, width = 12, height = 6
        properties = {
          title  = "Latest MM_EVENT lines"
          region = var.aws_region
          query  = "SOURCE '${local.app_log_group}' | fields @timestamp, kubernetes.pod_name, log | filter log like /MM_EVENT/ | sort @timestamp desc | limit 50"
          view   = "table"
        }
      },
    ]
  })
}

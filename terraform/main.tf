provider "aws" {
  region = var.aws_region
}

# Data sources for secrets stored in SSM Parameter Store. These used to read
# through a second provider aliased to sa-east-1 while every other resource
# defaulted to us-east-1. Now that var.aws_region is sa-east-1 too, the alias
# was a duplicate of the default provider and has been removed.
data "aws_ssm_parameter" "github_token" {
  name = "/${var.project_name}/${var.environment}/github_token"
}

data "aws_ssm_parameter" "anthropic_api_key" {
  name = "/${var.project_name}/${var.environment}/anthropic_api_key"
}

data "aws_ssm_parameter" "app_api_key" {
  name = "/${var.project_name}/${var.environment}/app_api_key"
}

# 1. ECR Repository to store the Docker Image
#
# `region` is stated explicitly, and that is a deliberate change: this resource
# was created in sa-east-1 while every other managed resource in this state is
# in us-east-1, and because the attribute is Computed the provider kept honouring
# the stored value instead of the provider default. Lightsail can only pull from
# a private ECR repository in its own Region, so the split has to end. `region`
# is ForceNew, so the first apply after this destroys the sa-east-1 repository
# and creates a us-east-1 one; `force_delete` below already permits that, and
# scripts/deploy.js pushes the image immediately afterwards in the same run.
resource "aws_ecr_repository" "agent_server" {
  name                 = "${var.project_name}-server"
  region               = var.aws_region
  image_tag_mutability = "MUTABLE"
  force_delete         = true

  image_scanning_configuration {
    scan_on_push = true
  }

  tags = {
    Project = var.project_name
  }
}

# Deploys now push an immutable per-commit tag (see scripts/deploy.js), so images
# accumulate rather than overwriting one another. Ten is enough history to roll
# back by hand without paying to store every build ever made.
resource "aws_ecr_lifecycle_policy" "agent_server" {
  repository = aws_ecr_repository.agent_server.name
  region     = var.aws_region

  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Expire untagged images after a day"
        selection = {
          tagStatus   = "untagged"
          countType   = "sinceImagePushed"
          countUnit   = "days"
          countNumber = 1
        }
        action = { type = "expire" }
      },
      {
        rulePriority = 2
        description  = "Keep the 10 most recent tagged images"
        selection = {
          tagStatus   = "any"
          countType   = "imageCountMoreThan"
          countNumber = 10
        }
        action = { type = "expire" }
      }
    ]
  })
}

# 2. Lightsail Container Service
#
# Replaces an ECS Express Gateway service. That resource provisioned, on the
# project's behalf, an internet-facing ALB with one Elastic IP per default-VPC
# availability zone — six of them — plus target groups, an ACM certificate,
# CloudWatch alarms and an autoscaling target. That ingress was roughly 80% of
# the stack's bill for a service whose compute costs about $9/month. Lightsail
# bundles compute, a public HTTPS endpoint and a managed certificate into one
# flat $7/month with no load balancer and no public-IPv4 line items.
resource "aws_lightsail_container_service" "agent" {
  name = "${var.project_name}-service"
  # `region` is stated explicitly for the same reason as aws_ecr_repository.agent_server
  # above: the attribute is Computed, so leaving it unset means a changed provider
  # default region is silently ignored and this resource keeps living wherever it was
  # last created. Being explicit here is what makes region migrations actually move it.
  region = var.aws_region
  power  = "nano" # 0.25 vCPU / 0.5 GB — the same size as the Fargate task

  # MUST stay 1. SQLiteCheckpointer (src/storage/sqlite.ts) writes to a file on
  # the container's own filesystem, so each node would keep a private, divergent
  # copy of the conversation history and a thread would remember or forget
  # depending on which node answered. The Express Gateway service this replaces
  # had an autoscaling target capped at 20 tasks and the same latent problem;
  # pinning the scale makes single-writer SQLite an enforced property instead of
  # a consequence of low traffic. Raising this requires a shared checkpointer
  # first.
  scale = 1

  # Mints an IAM principal Lightsail uses to pull from ECR. The repository has to
  # grant it explicitly — see aws_ecr_repository_policy.lightsail_pull below.
  private_registry_access {
    ecr_image_puller_role {
      is_active = true
    }
  }

  tags = {
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_ecr_repository_policy" "lightsail_pull" {
  repository = aws_ecr_repository.agent_server.name
  region     = var.aws_region

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AllowLightsailPull"
        Effect = "Allow"
        Principal = {
          AWS = aws_lightsail_container_service.agent.private_registry_access[0].ecr_image_puller_role[0].principal_arn
        }
        Action = [
          "ecr:BatchGetImage",
          "ecr:GetDownloadUrlForLayer"
        ]
      }
    ]
  })
}

# 3. The running deployment
#
# `image` carries var.image_tag rather than a hardcoded `:latest`. This is the
# same trap PR #48 fixed for ECS: `:latest` is a constant string, so pushing new
# content to it produces no Terraform diff, no new deployment version, and the
# service goes on serving whatever it last pulled while the new image sits unused
# in ECR. An immutable per-commit tag makes the diff real. scripts/deploy.js
# supplies it.
resource "aws_lightsail_container_service_deployment_version" "agent" {
  service_name = aws_lightsail_container_service.agent.name
  # Same Computed-attribute trap as the service resource above.
  region = var.aws_region

  container {
    container_name = "agent"
    image          = "${aws_ecr_repository.agent_server.repository_url}:${var.image_tag}"

    ports = {
      8080 = "HTTP"
    }

    # Lightsail has no equivalent of the ECS `secret {}` block, so the three SSM
    # values are passed as ordinary environment variables and are readable by
    # anyone holding lightsail:GetContainerServiceDeployments. Fetching them at
    # runtime instead would mean giving the container AWS credentials it does not
    # currently have.
    #
    # SQLITE_DB_PATH stays relative: SQLiteCheckpointer resolves it against
    # projectRoot, i.e. /usr/src/app, which is writable here.
    environment = {
      NODE_ENV                     = "production"
      PORT                         = "8080"
      SQLITE_DB_PATH               = "state.db"
      LANGCHAIN_TRACING_V2         = var.langchain_tracing_v2
      LANGCHAIN_API_KEY            = var.langchain_api_key
      LANGCHAIN_PROJECT            = var.langchain_project
      LANGSMITH_TRACING            = "true"
      LANGSMITH_API_KEY            = var.langchain_api_key
      LANGSMITH_PROJECT            = var.langchain_project
      LANGSMITH_ENDPOINT           = "https://api.smith.langchain.com"
      LANGSMITH_TRACING_BACKGROUND = "false"
      GITHUB_ACCESS_TOKEN          = data.aws_ssm_parameter.github_token.value
      ANTHROPIC_API_KEY            = data.aws_ssm_parameter.anthropic_api_key.value
      AWS_APP_API_KEY              = data.aws_ssm_parameter.app_api_key.value
    }
  }

  # /health is registered ahead of the X-API-Key middleware in src/server.ts, so
  # the health check needs no credentials.
  public_endpoint {
    container_name = "agent"
    container_port = 8080

    health_check {
      path          = "/health"
      success_codes = "200"
    }
  }

  # The pull happens the moment the deployment is created, so the repository
  # policy has to be in place first.
  depends_on = [aws_ecr_repository_policy.lightsail_pull]
}

# CloudFront Distribution pointing to the Lightsail container service.
#
# Deliberately the same resource, and therefore the same distribution and the same
# hostname: patb-cli hardcodes it. Only the origin moves.
resource "aws_cloudfront_distribution" "agent_cdn" {
  origin {
    # The Lightsail URL arrives as "https://host/" — strip both ends.
    domain_name = replace(aws_lightsail_container_service.agent.url, "/^https?://|/$/", "")
    origin_id   = "LightsailContainerOrigin"

    custom_origin_config {
      http_port  = 80
      https_port = 443
      # Lightsail's public endpoint serves HTTPS only.
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]

      # 60s is CloudFront's ceiling without a quota increase. A run emits nothing
      # between the start and the end of a model turn, and one measured at 66s of
      # silence — past this timeout on its own. The SSE keepalive in src/server.ts
      # is what actually keeps the connection alive; this raises the ceiling from
      # the 30s default so a single slow first byte is not fatal either.
      origin_read_timeout      = 60
      origin_keepalive_timeout = 60
    }
  }

  enabled         = true
  is_ipv6_enabled = true
  comment         = "CDN for Pinky and the Brain Agent Service"

  default_cache_behavior {
    allowed_methods  = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods   = ["GET", "HEAD"]
    target_origin_id = "LightsailContainerOrigin"

    # `Host` is deliberately absent: Lightsail routes by Host, so forwarding the
    # viewer's hostname would make it reject the request. Everything else the API
    # needs — notably X-API-Key — is here.
    forwarded_values {
      query_string = true
      headers      = ["Accept", "Accept-Encoding", "Accept-Language", "Authorization", "Content-Type", "Origin", "X-API-Key"]

      cookies {
        forward = "all"
      }
    }

    viewer_protocol_policy = "redirect-to-https"
    min_ttl                = 0
    default_ttl            = 0
    max_ttl                = 0
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }

  tags = {
    Project     = var.project_name
    Environment = var.environment
  }
}

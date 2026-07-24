output "apprunner_service_url" {
  value       = try(aws_ecs_express_gateway_service.agent_service.ingress_paths[0].endpoint, "")
  description = "The URL of the deployed ECS Express service."
}

output "ecr_repository_url" {
  value       = aws_ecr_repository.agent_server.repository_url
  description = "The ECR repository URL to push the Docker image to."
}

output "ecs_cluster_arn" {
  value       = aws_ecs_cluster.main.arn
  description = "ARN of the ECS cluster. The deploy script parses the region out of it, since the ECS resources do not live in the same region as the ECR repository."
}

output "ecs_service_name" {
  value       = aws_ecs_express_gateway_service.agent_service.service_name
  description = "Name of the ECS service the deploy script forces a new deployment on."
}

output "cloudfront_service_url" {
  value       = "https://${aws_cloudfront_distribution.agent_cdn.domain_name}"
  description = "The static, permanent CloudFront URL of the deployed ECS Express service."
}

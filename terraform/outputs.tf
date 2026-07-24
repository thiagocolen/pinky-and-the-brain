output "ecr_repository_url" {
  value       = aws_ecr_repository.agent_server.repository_url
  description = "The ECR repository URL to push the Docker image to."
}

output "lightsail_service_url" {
  value       = aws_lightsail_container_service.agent.url
  description = "The Lightsail container service's own HTTPS endpoint. Verify against this before pointing CloudFront at it, and use it directly for anything CloudFront's 60s origin read timeout would cut short."
}

output "cloudfront_service_url" {
  value       = "https://${aws_cloudfront_distribution.agent_cdn.domain_name}"
  description = "The static, permanent CloudFront URL of the agent service. This is the host patb-cli targets; it survives the origin behind it being replaced."
}

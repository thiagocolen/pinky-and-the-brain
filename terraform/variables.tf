variable "aws_region" {
  type    = string
  default = "sa-east-1"
}

variable "project_name" {
  type    = string
  default = "pinky-and-the-brain-agents"
}

variable "environment" {
  type    = string
  default = "dev"
}

variable "langchain_tracing_v2" {
  type    = string
  default = "true"
}

variable "langchain_api_key" {
  type      = string
  sensitive = true
  default   = ""
}

variable "langchain_project" {
  type    = string
  default = "pinky-and-the-brain-agents"
}

# The container image tag the Lightsail deployment runs. Must change whenever the
# image changes: Terraform can only see a new deployment is needed if the string
# it compares differs, and `latest` never does. scripts/deploy.js passes the short
# commit SHA. The default exists so a bare `terraform plan` works.
variable "image_tag" {
  type    = string
  default = "latest"
}

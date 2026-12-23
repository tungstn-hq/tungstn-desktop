# GitHub's hosted Ubuntu runner includes Ruby and its YAML parser.
require "yaml"

def pinned?(reference)
  return false unless reference.is_a?(String)
  return true if reference.start_with?("./")
  return reference.match?(%r{\Adocker://[^@\s]+@sha256:[a-f0-9]{64}\z}) if reference.start_with?("docker://")
  reference.match?(%r{\A[^@\s]+/[^@\s]+@[a-f0-9]{40}\z})
end

files = Dir.glob(File.join(__dir__, "workflows", "*.{yaml,yml}"))
failures = files.flat_map do |file|
  jobs = YAML.safe_load(File.read(file), aliases: true).fetch("jobs")
  jobs.flat_map do |name, job|
    ([job] + job.fetch("steps", [])).map do |entry|
      next unless entry.key?("uses") && !pinned?(entry["uses"])
      "#{file} job #{name} has an unpinned action #{entry['uses'].inspect}"
    end.compact
  end
end
abort failures.join("\n") unless failures.empty?

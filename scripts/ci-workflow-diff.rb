# Called only by scripts/ci-changes, with base and head workflow blobs. Print the
# success word only when the one audited exception applies. No YAML objects are
# deserialized: copy the node tree to hashes, lists and uninterpreted scalars.
Scalar = Struct.new(:style, :value)
PHONE_JOB = 'iphone'.freeze
STEP_KEYS = %w[name id if uses run shell with env working-directory continue-on-error timeout-minutes].freeze

class Uncertain < StandardError; end

def tree(node, top = false)
  raise Uncertain if node.tag || node.anchor
  case node
  when Psych::Nodes::Mapping
    map = {}
    seen = {}
    node.children.each_slice(2) do |key, value|
      # Plain YAML 1.1 words (notably `on`) and YAML 1.2 string keys are
      # not interchangeable. Only `on` at the workflow root is understood.
      raise Uncertain unless key.is_a?(Psych::Nodes::Scalar) && !key.tag && !key.anchor
      name = key.value
      raise Uncertain unless /\A[A-Za-z_][A-Za-z0-9_.-]*\z/.match?(name)
      folded = name.downcase
      raise Uncertain if seen[folded]
      if key.plain && /\A(?:y|n|yes|no|on|off|true|false|null)\z/i.match?(name)
        raise Uncertain unless top && name == 'on'
      end
      seen[folded] = true
      map[name] = tree(value)
    end
    map
  when Psych::Nodes::Sequence
    node.children.map { |child| tree(child) }
  when Psych::Nodes::Scalar
    # Keep style too: don't silently coerce strings, booleans, numbers or times.
    Scalar.new(node.style, node.value)
  else
    raise Uncertain
  end
end

def workflow(path)
  text = File.binread(path, 512_001)
  raise Uncertain if !text || text.empty? || text.bytesize > 512_000
  # YAML readers disagree on whether U+0085, U+2028 and U+2029 start a new line.
  raise Uncertain if /\xC2\x85|\xE2\x80[\xA8\xA9]/n.match?(text)
  docs = YAML.parse_stream(text).children
  raise Uncertain unless docs.size == 1 && docs[0].version.empty? && docs[0].tag_directives.empty?
  root = tree(docs[0].root, true)
  raise Uncertain unless root.is_a?(Hash) && root.key?('on') && root['jobs'].is_a?(Hash)
  # A reusable workflow can publish results to callers outside this file.
  on = root['on']
  raise Uncertain if references_call?(on)
  root
end

def references_call?(value)
  case value
  when Hash then value.keys.any? { |key| key.casecmp('workflow_call') == 0 }
  when Array then value.any? { |child| references_call?(child) }
  when Scalar then value.value.casecmp('workflow_call') == 0
  else false
  end
end

def reads_phone?(value)
  case value
  when Hash then value.any? { |key, child| phone_reference?(key) || reads_phone?(child) }
  when Array then value.any? { |child| reads_phone?(child) }
  when Scalar then phone_reference?(value.value)
  else false
  end
end

def phone_reference?(text)
  # An indexed reference can compute the name, so don't try to interpret it.
  /\bneeds\s*(?:\[|\.\s*iphone\b)/i.match?(text)
end

def independent_job?(job, ids)
  return false unless job.is_a?(Hash)
  if (dependency = job.find { |key, _| key.casecmp('needs') == 0 })
    value = dependency[1]
    needs = value.is_a?(Array) ? value : [value]
    return false unless needs.all? do |id|
      id.is_a?(Scalar) && id.value.casecmp(PHONE_JOB) != 0 && ids.include?(id.value)
    end
  end
  !reads_phone?(job)
end

def comparable_phone?(job)
  return false unless job.is_a?(Hash) && !job.key?('uses')
  if job.key?('timeout-minutes')
    minutes = job['timeout-minutes']
    return false unless minutes.is_a?(Scalar) && minutes.style == Psych::Nodes::Scalar::PLAIN &&
      /\A[1-9][0-9]*\z/.match?(minutes.value)
  end
  steps = job['steps']
  steps.is_a?(Array) && !steps.empty? && steps.all? do |step|
    step.is_a?(Hash) && (step.keys - STEP_KEYS).empty? &&
      (step['run'].is_a?(Scalar) ^ step['uses'].is_a?(Scalar))
  end
end

begin
  exit 1 unless ARGV.size == 2
  base, head = ARGV.map { |path| workflow(path) }
  base_jobs, head_jobs = base.delete('jobs'), head.delete('jobs')
  ids = base_jobs.keys
  exit 1 unless base == head && ids == head_jobs.keys
  before, after = base_jobs.delete(PHONE_JOB), head_jobs.delete(PHONE_JOB)
  exit 1 unless before != after && comparable_phone?(before) && comparable_phone?(after)
  exit 1 unless base_jobs == head_jobs && base_jobs.values.all? { |job| independent_job?(job, ids) }
  local = %w[steps timeout-minutes]
  exit 1 unless before.reject { |k, _| local.include?(k) } == after.reject { |k, _| local.include?(k) }
  puts 'iphone-only'
rescue StandardError, SystemStackError
  warn 'Could not compare CI workflows.'
  exit 1
end

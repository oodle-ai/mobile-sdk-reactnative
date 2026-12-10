Pod::Spec.new do |s|
  s.name = 'Crasher'
  s.version = '1.0.0'
  s.summary = 'test crashes'
  s.author = 'x'
  s.homepage = 'https://example.com'
  s.platforms = { :ios => '16.4' }
  s.source = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = "**/*.swift"
end

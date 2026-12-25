Pod::Spec.new do |s|
  s.name = 'OpensteerBoundedCommits'
  s.version = '1.0.0'
  s.summary = 'Bounds how often React Native retries one screen update'
  s.description = 'Turns on the React Native protection that stops a running animation from keeping the JavaScript thread in one commit forever.'
  s.license = { :type => 'MIT' }
  s.author = 'Opensteer'
  s.homepage = 'https://opensteer.com'
  s.platforms = { :ios => '16.0' }
  s.swift_version = '5.9'
  s.source = { :git => '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.{h,mm,swift}'
  install_modules_dependencies(s)
end

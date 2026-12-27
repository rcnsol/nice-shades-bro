module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testRegex: '\\.test\\.ts$',
  moduleFileExtensions: ['ts', 'js'],
  clearMocks: true,
};

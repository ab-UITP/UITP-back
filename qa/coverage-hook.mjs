import v8 from 'node:v8'
process.on('message', message => {
  if(message === 'qa-stop') { v8.takeCoverage(); setTimeout(()=>process.exit(0),2000).unref(); process.emit('SIGTERM') }
})

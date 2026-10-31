// pm2 process file: keeps the server running and restarts it if it exits.
// pm2 start ecosystem.config.cjs && pm2 save   (see README for start-on-boot)
module.exports = {
  apps: [{
    name: 'getflashed',
    script: 'server.js',
    cwd: __dirname,
    restart_delay: 2000,
    max_restarts: 20,
    kill_timeout: 6000,
    out_file: 'logs/out.log',
    error_file: 'logs/error.log',
    env: { NODE_ENV: 'production' },
  }],
};

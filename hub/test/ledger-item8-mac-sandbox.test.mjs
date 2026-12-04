import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync,spawnSync} from 'node:child_process'
import {seatbelt as codexSeatbelt} from '../src/adapters/codex-run.mjs'
import {seatbelt as dshSeatbelt} from '../src/adapters/dsh-run.mjs'
import {
  isSensitiveReadOnlyPath,
  linkWorktreeNodeModulesReadOnly,
  resolveNodeBinDirs,
  resolveSandboxPolicy,
  writeSandboxAudit
} from '../src/sandbox-policy.mjs'
import {isIgnoredArtifactPath} from '../src/ledger.mjs'

const isMacWithSandbox=process.platform==='darwin' && fs.existsSync('/usr/bin/sandbox-exec')
const chromeBin='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const npmBin=path.join(path.dirname(process.execPath),'npm')

// Minimal replica of the pre-fix Codex seatbelt (no Node/npm toolchain dir, no localhost bind, no Chrome, no external RO paths)
function oldStrictSeatbelt(home,cwd,workspace,port) {
  const devPaths=['/Library/Developer','/opt/homebrew'].filter(p=>fs.existsSync(p))
  const paths=[...new Set([home,cwd,workspace,...devPaths,'/System','/usr/lib','/usr/share','/Library/Apple',
    '/private/etc','/private/var/db/timezone','/dev','/bin','/usr/bin'].filter(Boolean))]
  return `(version 1)
(deny default)
(allow process-exec process-fork sysctl-read)
(allow process-info* signal (target self))
(allow mach-lookup (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent"))
(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))
(allow file-read-metadata)
(allow file-read-data (literal "/"))
(allow file-read* file-map-executable ${paths.map(p=>`(subpath ${JSON.stringify(p)})`).join(' ')})
(allow file-write* (subpath ${JSON.stringify(home)}) (subpath ${JSON.stringify(cwd)}) (subpath ${JSON.stringify(workspace)}) (literal "/dev/null"))
(allow network-outbound (remote ip "localhost:${port}"))`
}

test('#8: 策略默认收紧、敏感路径强拦截、声明式放行生成可审计 .sandbox-audit.json',t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-item8-pol-')))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
  const ws=path.join(tmp,'ws')
  const extDoc=path.join(tmp,'ref-spec.md')
  const fakeEnv=path.join(tmp,'.env')
  fs.mkdirSync(ws,{recursive:true})
  fs.writeFileSync(extDoc,'# External Ref\n')
  fs.writeFileSync(fakeEnv,'SECRET=1\n')

  // Default policy: local server & headless browser remain CLOSED
  const strict=resolveSandboxPolicy({description:'普通任务',spec:{}},{cwd:ws,workspace:ws})
  assert.equal(strict.mode,'strict_default')
  assert.equal(strict.allowLocalServer,false)
  assert.equal(strict.allowHeadlessBrowser,false)
  assert.equal(strict.readOnlyPaths.length,0)

  // Sensitive paths are strictly denied even if explicitly requested
  assert.equal(isSensitiveReadOnlyPath(path.join(os.homedir(),'.ssh')),true)
  assert.equal(isSensitiveReadOnlyPath('/Users/demo/agent-console/hub/config.json'),true)
  assert.equal(isSensitiveReadOnlyPath(fakeEnv),true)

  const declared=resolveSandboxPolicy({
    description:`只读参考路径：${extDoc}\n`,
    spec:{sandbox:{allow_visual_check:true,read_only_paths:[fakeEnv,'/nonexistent/path/missing.md']}}
  },{cwd:ws,workspace:ws})
  assert.equal(declared.mode,'declared_grants')
  assert.equal(declared.allowLocalServer,true)
  assert.equal(declared.allowHeadlessBrowser,true)
  assert.deepEqual(declared.readOnlyPaths,[extDoc])
  assert.equal(declared.rejectedReadOnlyPaths.some(r=>r.path===fakeEnv && r.reason==='sensitive_path_denied'),true)
  assert.equal(declared.rejectedReadOnlyPaths.some(r=>r.path==='/nonexistent/path/missing.md' && r.reason==='not_found'),true)

  const audit=writeSandboxAudit(ws,declared,{writeRoots:[ws],adapter:'codex-seatbelt'})
  assert.equal(fs.existsSync(path.join(ws,'.sandbox-audit.json')),true)
  assert.equal(isIgnoredArtifactPath('.sandbox-audit.json'),true,'审计文件不应混入交付物列表')
  assert.equal(audit.headless_browser_allowed,true)
  assert.deepEqual(audit.declared_readonly_paths,[extDoc])

  // Verify default Codex & DSH seatbelt strings stay tightened (no wildcard localhost bind by default)
  const defCodex=codexSeatbelt('/tmp/h','/tmp/c',43210,{workspace:'/tmp/w'})
  assert.doesNotMatch(defCodex,/network-bind/)
  assert.doesNotMatch(defCodex,/Google Chrome\.app/)
  const defDsh=dshSeatbelt('/tmp/h','/tmp/c','/tmp/w',43210)
  assert.doesNotMatch(defDsh,/network-bind/)
})

test('#8 放行前后对照实测：npm CLI、Worktree node_modules、项目外只读参考路径、本地静态服务器与无头 Chrome 截图',{skip:!isMacWithSandbox},t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-item8-live-')))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))

  const home=path.join(tmp,'home')
  const tmpDir=path.join(home,'tmp')
  const ws=path.join(tmp,'ws')
  const repo=path.join(tmp,'repo')
  const wt=path.join(ws,'repository')
  const extDir=path.join(tmp,'external-docs')
  const extFile=path.join(extDir,'design-spec.md')
  fs.mkdirSync(tmpDir,{recursive:true})
  fs.mkdirSync(path.join(ws,'outputs'),{recursive:true})
  fs.mkdirSync(path.join(repo,'node_modules','.bin'),{recursive:true})
  fs.mkdirSync(path.join(repo,'node_modules','vite-demo'),{recursive:true})
  fs.mkdirSync(extDir,{recursive:true})
  fs.writeFileSync(extFile,'EXTERNAL_SPEC_OK_2026\n')

  // Create a git repo with gitignored node_modules + a fake vite CLI inside repo/node_modules
  execFileSync('/usr/bin/git',['-C',repo,'init','-b','main'],{stdio:'ignore'})
  execFileSync('/usr/bin/git',['-C',repo,'config','user.name','Test'],{stdio:'ignore'})
  execFileSync('/usr/bin/git',['-C',repo,'config','user.email','t@local'],{stdio:'ignore'})
  fs.writeFileSync(path.join(repo,'.gitignore'),'node_modules/\n')
  fs.writeFileSync(path.join(repo,'index.html'),'<!doctype html><html><body style="background:#14213d;color:#fff;font-size:36px"><h1>Sandbox Visual Check OK</h1></body></html>\n')
  execFileSync('/usr/bin/git',['-C',repo,'add','-A'],{stdio:'ignore'})
  execFileSync('/usr/bin/git',['-C',repo,'commit','-m','init'],{stdio:'ignore'})
  execFileSync('/usr/bin/git',['-C',repo,'worktree','add','-b','agent-task/sb-test',wt,'HEAD'],{stdio:'ignore'})

  fs.writeFileSync(path.join(repo,'node_modules','vite-demo','index.js'),'module.exports = { version: "vite-demo-6.0" };\n')
  const fakeViteBin=path.join(repo,'node_modules','.bin','vite-demo')
  fs.writeFileSync(fakeViteBin,`#!${process.execPath}\nconst pkg = require('../vite-demo'); console.log('VITE_OK:' + pkg.version);\n`,{mode:0o755})

  const env={
    HOME:home,
    TMPDIR:tmpDir,
    PATH:[...resolveNodeBinDirs(),path.join(wt,'node_modules','.bin')].join(':'),
    LANG:'en_US.UTF-8'
  }
  const runInSb=(profile,cmd,args,opts={})=>spawnSync('/usr/bin/sandbox-exec',['-p',profile,cmd,...args],{
    cwd:wt,env,encoding:'utf8',timeout:25000,...opts
  })

  const beforeProfile=oldStrictSeatbelt(home,wt,ws,43999)
  const defaultNewProfile=codexSeatbelt(home,wt,43999,{workspace:ws,repoPath:repo})

  // --- (1) npm CLI read: BEFORE fails (EPERM) vs AFTER succeeds ---
  if(fs.existsSync(npmBin) && !npmBin.startsWith('/opt/homebrew') && !npmBin.startsWith('/usr/bin')) {
    const npmBefore=runInSb(beforeProfile,npmBin,['--version'])
    assert.notEqual(npmBefore.status,0,'放行前旧沙箱运行 npm --version 应被拦截')
    const npmAfter=runInSb(defaultNewProfile,npmBin,['--version'])
    assert.equal(npmAfter.status,0,`放行后 npm --version 应成功: ${npmAfter.stderr}`)
    assert.match(npmAfter.stdout.trim(),/^\d+\.\d+\.\d+/)
  }

  // --- (2) Worktree without node_modules -> read-only symlink + Seatbelt RO grant ---
  const viteBefore=runInSb(beforeProfile,'/bin/sh',['-c','./node_modules/.bin/vite-demo'])
  assert.notEqual(viteBefore.status,0,'无 node_modules 链接且旧沙箱时应无法启动 worktree 依赖 CLI')
  const linked=linkWorktreeNodeModulesReadOnly(wt,repo)
  assert.equal(linked.length,1)
  assert.equal(execFileSync('/usr/bin/git',['-C',wt,'status','--porcelain'],{encoding:'utf8'}).trim(),'','软链 gitignored node_modules 不得污染 git status')
  const viteAfter=runInSb(defaultNewProfile,'/bin/sh',['-c','./node_modules/.bin/vite-demo'])
  assert.equal(viteAfter.status,0,`放行后 worktree 应成功启动依赖 CLI: ${viteAfter.stderr}`)
  assert.match(viteAfter.stdout,/VITE_OK:vite-demo-6\.0/)
  // Writing to main repo's node_modules MUST STILL be blocked by Seatbelt!
  const nmWriteBlocked=runInSb(defaultNewProfile,'/bin/sh',['-c','echo bad > ./node_modules/pollute.txt'])
  assert.notEqual(nmWriteBlocked.status,0,'主仓 node_modules 必须保持严格只读，禁止写入')
  assert.equal(fs.existsSync(path.join(repo,'node_modules','pollute.txt')),false)

  // --- (3) Project-external read-only reference path: default blocked vs declared RO allowed (write still blocked!) ---
  const extBefore=runInSb(defaultNewProfile,'/bin/cat',[extFile])
  assert.notEqual(extBefore.status,0,'未声明时项目外路径读取必须保持拦截')
  const extTask={spec:{sandbox:{read_only_paths:[extDir]}}}
  const extProfile=codexSeatbelt(home,wt,43999,{workspace:ws,repoPath:repo,task:extTask})
  const extAfter=runInSb(extProfile,'/bin/cat',[extFile])
  assert.equal(extAfter.status,0,`声明只读参考路径后应可读: ${extAfter.stderr}`)
  assert.match(extAfter.stdout,/EXTERNAL_SPEC_OK_2026/)
  const extWriteBlocked=runInSb(extProfile,'/bin/sh',['-c',`echo hack >> ${JSON.stringify(extFile)}`])
  assert.notEqual(extWriteBlocked.status,0,'项目外只读参考路径严禁写入')
  assert.equal(fs.readFileSync(extFile,'utf8'),'EXTERNAL_SPEC_OK_2026\n')

  // --- (4) Local static server: default blocked (EPERM) vs declared allow_local_server succeeds ---
  const serverScript=`
    const http = require('node:http');
    const fs = require('node:fs');
    const srv = http.createServer((req, res) => {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(fs.readFileSync('index.html', 'utf8'));
    });
    srv.listen(0, '127.0.0.1', async () => {
      try {
        const port = srv.address().port;
        const r = await fetch('http://127.0.0.1:' + port + '/');
        const txt = await r.text();
        console.log('STATIC_OK:' + r.status + ':' + txt.includes('Sandbox Visual Check OK'));
        srv.close(() => process.exit(0));
      } catch (e) { console.error(e); process.exit(2); }
    });
    srv.on('error', e => { console.error(e.code || e.message); process.exit(3); });
  `
  const srvBefore=runInSb(defaultNewProfile,process.execPath,['-e',serverScript])
  assert.notEqual(srvBefore.status,0,'默认收紧沙箱应阻断本地静态服务器 listen')
  const srvProfile=codexSeatbelt(home,wt,43999,{workspace:ws,repoPath:repo,task:{spec:{sandbox:{allow_local_server:true}}}})
  const srvAfter=runInSb(srvProfile,process.execPath,['-e',serverScript])
  assert.equal(srvAfter.status,0,`声明 allow_local_server 后应允许本地回环静态服务: ${srvAfter.stderr}`)
  assert.match(srvAfter.stdout,/STATIC_OK:200:true/)

  // --- (5) Static server + REAL Headless Chrome screenshot: default blocked vs declared allow_headless_browser succeeds ---
  if(fs.existsSync(chromeBin)) {
    const outPng=path.join(ws,'outputs','visual-check.png')
    const chromeScript=`
      const http = require('node:http');
      const fs = require('node:fs');
      const {spawn} = require('node:child_process');
      const srv = http.createServer((req, res) => {
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(fs.readFileSync('index.html', 'utf8'));
      });
      srv.listen(0, '127.0.0.1', () => {
        const port = srv.address().port;
        const ch = spawn(${JSON.stringify(chromeBin)}, [
          '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
          '--no-default-browser-check', '--disable-background-networking',
          '--window-size=800,600',
          '--user-data-dir=' + ${JSON.stringify(path.join(home,'chrome-profile'))},
          '--screenshot=' + ${JSON.stringify(outPng)},
          'http://127.0.0.1:' + port + '/'
        ], {stdio: ['ignore', 'pipe', 'pipe']});
        let stderr = '';
        ch.stderr.on('data', d => { stderr += d.toString('utf8'); });
        ch.on('error', e => { srv.close(); console.error('CHROME_ERR', e.message); process.exit(5); });
        ch.on('close', code => {
          srv.close();
          if (code !== 0) {
            console.error('CHROME_FAIL', code, stderr.slice(-1000));
            process.exit(code || 4);
          }
          console.log('CHROME_OK:' + fs.statSync(${JSON.stringify(outPng)}).size);
          process.exit(0);
        });
      });
      srv.on('error', e => { console.error(e.code || e.message); process.exit(3); });
    `
    const chromeBefore=runInSb(defaultNewProfile,process.execPath,['-e',chromeScript])
    assert.notEqual(chromeBefore.status,0,'默认沙箱应阻断静态服务器与无头 Chrome 截图')
    assert.equal(fs.existsSync(outPng),false)

    const visualProfile=codexSeatbelt(home,wt,43999,{workspace:ws,repoPath:repo,task:{spec:{sandbox:{allow_headless_browser:true}}}})
    const chromeAfter=runInSb(visualProfile,process.execPath,['-e',chromeScript])
    assert.equal(chromeAfter.status,0,`声明 allow_headless_browser 后无头 Chrome 应成功截取本地页面: ${chromeAfter.stderr}`)
    assert.match(chromeAfter.stdout,/CHROME_OK:\d+/)
    const pngBuf=fs.readFileSync(outPng)
    assert.ok(pngBuf.length>1000,'截图 PNG 应为真实非空渲染图像')
    assert.deepEqual(pngBuf.subarray(0,8),Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),'截图文件须具合法 PNG 文件头')
  }
})

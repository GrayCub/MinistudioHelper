// npm run compile-tests && node tools/lsp-test.cjs <LuaLS server directory>
const fs = require("node:fs");
const path = require("node:path");
const {spawn} = require("node:child_process");
const {pathToFileURL} = require("node:url");
const assert = require("node:assert/strict");
const {generate,publish} = require("../out/tree");
const {exportedAliases} = require("../out/analysis");
const server = process.argv[2];
const temp = fs.mkdtempSync(path.resolve("out/lsp-"));
const root = path.join(temp,"map");
const addon = path.resolve("luals-addon");
const scripts = path.join(root,"data/scriptFiles/game/MainStorage");
const url = file => pathToFileURL(file).href.replace(/^file:\/\/\/([A-Z]):/,(_,x)=>"file:///"+x.toLowerCase()+"%3A");
const config = {
    runtime:{version:"Lua 5.1",plugin:path.join(addon,"plugin.lua")},
    workspace:{library:[path.join(addon,"sdk_types"),path.join(root,".ministudio")],checkThirdParty:false},
    diagnostics:{severity:{"param-type-mismatch":"Error","assign-type-mismatch":"Error","return-type-mismatch":"Error"}}
};
const node = (name,className="SandboxNode",children=[])=>({name,className,children});
const mod = name => node(name,"ModuleScript");
const dump = node("game","GameNode",[node("MainStorage","MainStorage",
    ["A","B"].map(n=>node(n,"SandboxNode",[mod("Config"),mod("Test")]))),node("WorkSpace","WorkSpace")]);
const globals = 'Framework = {}\nFramework.Storage = game:GetService("MainStorage")\n';
const aliases = exportedAliases(globals);
const {files} = generate(dump,aliases);
publish(path.join(root,".ministudio"),files);
const code = [
    "local parent = script.Parent",
    "local result = require(parent.Config)",
    "local fw = _G.Framework",
    "local other = require(fw.Storage.B:WaitForChild('Config', 2))",
    "local storage = game:GetService('MainStorage')",
    "local same = require(storage['A'].Config)",
    "local folder = storage:WaitForChild('A')",
    "local ghost = storage.DoesNotExist",
    "local camera = game.WorkSpace.CurrentCamera",
    "camera.FieldOfView = 'bad'",
    "local answer = result.answer",
    "local cloned = camera:Clone()",
    "local gui = game:GetService('Players').LocalPlayer:WaitForChild('PlayerGui')",
    "return {parent,result,other,storage,same,folder,ghost,answer,cloned,gui}",
].join("\n");
for(const n of ["A","B"]){
    const dir = path.join(scripts,n);
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,"Config.lua"),n==="A"?"return {answer = 42}":"return {label = 'second'}");
    fs.writeFileSync(path.join(dir,"Test.lua"),code);
}
fs.writeFileSync(path.join(scripts,"Global.lua"),globals);
if(process.argv.includes("--core")){
    const res=require("node:child_process").spawnSync(path.resolve(server,"bin/lua-language-server.exe"),
        [path.resolve("tools/core.lua"),server,temp,addon],{stdio:"inherit",windowsHide:true});
    console.log(temp);
    process.exit(res.status ?? 1);
}
const child=spawn(path.resolve(server,"bin/lua-language-server.exe"),["--logpath="+path.join(temp,"log"),"--metapath="+path.join(temp,"meta")],{cwd:server,windowsHide:true,stdio:["pipe","pipe","inherit"]});
console.log(temp);
child.on('exit',code=>{if(pending.size){console.error('early exit',code);clearTimeout(timeout);process.exitCode=1;}});
let seq=0,buffer=Buffer.alloc(0);
const pending=new Map(),diagnostics=new Map();
const send=data=>{
    const body=JSON.stringify({jsonrpc:"2.0",...data});
    child.stdin.write("Content-Length: "+Buffer.byteLength(body)+"\r\n\r\n"+body);
};
const notify=(method,params)=>send({method,params});
function ask(method,params){
    return new Promise((resolve,reject)=>{
        const id=++seq;
        pending.set(id,{resolve,reject});
        send({id,method,params});
    });
}
function handle({method,id,result,error,params}){
    if(!method){
        const waiter=pending.get(id);
        if(waiter){ pending.delete(id); if(error)waiter.reject(error);else waiter.resolve(result); }
    }else if(id!==undefined){
        const reply=method==="workspace/configuration"?params.items.map(i=>i.section==="Lua"?config:null):null;
        send({id,result:reply});
    }else if(method==="textDocument/publishDiagnostics"){
        diagnostics.set(params.uri,params.diagnostics);
    }else if(method==="window/showMessage" || (method==="window/logMessage" && params.type===1)){
        console.log(method,params.message);
    }
}
child.stdout.on("data",data=>{
    buffer=Buffer.concat([buffer,data]);
    while(true){
        const i=buffer.indexOf("\r\n\r\n");
        if(i<0)break;
        const len=Number(buffer.subarray(0,i).toString().match(/Content-Length: (\d+)/i)[1]);
        if(buffer.length<i+4+len)break;
        handle(JSON.parse(buffer.subarray(i+4,i+4+len)));
        buffer=buffer.subarray(i+4+len);
    }
});
const timeout=setTimeout(()=>{child.kill();process.exit(2);},75000);
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function run(){
    await ask("initialize",{processId:process.pid,rootUri:url(root),workspaceFolders:[{name:"Test",uri:url(root)}],
        initializationOptions:{workspaceTrusted:true},capabilities:{workspace:{configuration:true,workspaceFolders:true},
        textDocument:{completion:{completionItem:{snippetSupport:true}},hover:{contentFormat:["markdown"]}}}});
    notify("initialized",{});
    const doc=n=>({uri:url(path.join(scripts,n,"Test.lua"))});
    for(const n of ["A","B"])notify("textDocument/didOpen",{textDocument:{...doc(n),languageId:"lua",version:1,text:code}});
    await sleep(1000);
    const request=(method,line,character,n="A")=>ask("textDocument/"+method,{textDocument:doc(n),position:{line,character}});
    const hover=async(line,n="A")=>(await request("hover",line,7,n))?.contents?.value||"";
    const results=[];
    for(const line of [0,1,3,4,5,6,10,11,12]){
        results[line]=await hover(line);
        console.log(line,results[line].slice(0,170));
    }
    const b=await hover(1,"B");
    console.log("B",b.slice(0,145));
    const def=await request("definition",1,31);
    console.log("definition",JSON.stringify(def)?.slice(0,330));
    const completion=await request("completion",10,22);
    const labels=(completion?.items||completion||[]).map(item=>item.label);
    console.log("completion",labels.slice(0,10));
    const sig=await request("signatureHelp",4,34);
    console.log("signature",sig?.signatures?.length);
    await ask("textDocument/diagnostic",{textDocument:doc("A")});
    await sleep(850);
    const issues=diagnostics.get(doc("A").uri)||[];
    console.log("issues",issues.map(d=>[d.range.start.line,d.severity,d.code,d.message.slice(0,86)]));
    assert.match(results[0],/Node\.A/);
    assert.match(results[1],/answer/);
    assert.match(results[3],/label/);
    assert.match(results[5],/answer/);
    assert.match(results[6],/Node\.A/);
    assert.match(results[11],/Camera/);
    assert.match(results[12],/PlayerGui/);
    assert.match(b,/label/);
    assert.match(JSON.stringify(def),/A\/Config\.lua/);
    assert.ok(labels.includes("answer"));
    assert.ok(sig?.signatures?.length);
    assert.ok(issues.some(d=>d.range.start.line===9&&d.severity===1));
    assert.ok(issues.some(d=>d.range.start.line===7&&d.code==="undefined-field"));
    await ask("shutdown",null);
    notify("exit",null);
}
run().catch(err=>{console.error(err);process.exitCode=1;}).finally(()=>{clearTimeout(timeout);child.kill();});

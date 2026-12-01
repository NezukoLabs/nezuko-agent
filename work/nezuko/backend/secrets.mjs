export function createRedactor(initial=[]){
  const secrets=new Set(initial.filter(value=>typeof value==='string'&&value));
  const redact=value=>{
    let text=String(value??'');for(const secret of secrets)text=text.split(secret).join('[已隐藏密钥]');
    return text.replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi,'Bearer [已隐藏密钥]').replace(/sk-[A-Za-z0-9_-]{8,}/g,'[已隐藏密钥]');
  };
  redact.add=value=>{if(typeof value==='string'&&value)secrets.add(value);};return redact;
}

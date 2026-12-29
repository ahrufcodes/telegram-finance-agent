import { describe, expect, it } from "vitest";
import { UpdateProcessor } from "../src/update-processor";
import { getConversation, saveTurn } from "../src/session";
import { MemoryStorage } from "./fixtures";
describe("ordered, persistent update processing",()=>{
  it("serializes concurrent read/write sequences and deduplicates simultaneous retries",async()=>{
    const store=new MemoryStorage(),processor=new UpdateProcessor(store);
    const events:string[]=[];let lastRow=1;
    const write=async(label:string)=>{
      const next=lastRow+1;events.push(`start ${label}`);
      await new Promise(resolve=>setTimeout(resolve,10));lastRow=next;events.push(`row ${next} ${label}`);
    };
    const outcomes=await Promise.all([
      processor.run(1,()=>write("bread")),processor.run(2,()=>write("taxi")),processor.run(1,()=>write("duplicate")),
    ]);
    expect(events).toEqual(["start bread","row 2 bread","start taxi","row 3 taxi"]);
    expect(outcomes).toEqual(["processed","processed","duplicate"]);
  });
  it("remembers completed deliveries across processor restarts",async()=>{
    const storage=new MemoryStorage();let deletes=0;
    await new UpdateProcessor(storage).run(1,async()=>{deletes++;});
    expect(await new UpdateProcessor(storage).run(1,async()=>{deletes++;})).toBe("duplicate");
    expect(deletes).toBe(1);
  });
  it("does not replay a possibly committed mutation after interruption",async()=>{
    const storage=new MemoryStorage();let writes=0;
    await expect(new UpdateProcessor(storage).run(1,async()=>{writes++;throw Error("connection lost after write");})).rejects.toThrow();
    expect(await new UpdateProcessor(storage).run(1,async()=>{writes++;})).toBe("uncertain");
    expect(writes).toBe(1);
  });
  it("an error does not deadlock later updates",async()=>{
    const processor=new UpdateProcessor(new MemoryStorage());
    await expect(processor.run(1,async()=>{throw Error("failure");})).rejects.toThrow();
    expect(await processor.run(2,async()=>{})).toBe("processed");
  });
  it("bounds conversation history and expires old drafts",async()=>{
    const storage=new MemoryStorage(),conversation=await getConversation(storage,"1");
    for(let i=0;i<15;i++)await saveTurn(storage,"1",conversation,`input ${i}`,`reply ${i}`);
    expect((await getConversation(storage,"1")).history).toHaveLength(20);
    conversation.updatedAt=Date.now()-25*3600000;await storage.put("conversation:1",conversation);
    expect((await getConversation(storage,"1")).history).toEqual([]);
  });
});
